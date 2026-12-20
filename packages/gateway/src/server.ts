// Maven gateway: quotes, sessions, SSE candidates with a Maven boundary, two-step
// exact-amount decisions, idempotent close and co-signed manifests (PRD §4–§5).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import {
  ackMessage, countTokens, decisionAckMessage, digestOf, fmt, inputAmount, JobLedger, LedgerError, manifestDigest,
  parseAmount, POLICY_VERSION, QUOTE_VERSION, sha256Hex, signMessage, signQuote, TOKENIZER_ID, verifyVoucher, worstBill,
  type Asset, type Identity, type Manifest, type MockChain, type MockChannel, type Quote, type SignedQuote, type Voucher, type WorkOrder,
} from '@maven/protocol';
import { GatewayStore } from './store.ts';
import type { GenerationRoute } from './routes.ts';

export interface GatewayConfig {
  provider: Identity;
  recipient: string;
  network: string;
  asset: Asset;
  chain: MockChain;
  routes: GenerationRoute[];
  dbPath: string;
  priceVersion?: string;
  rates?: { input: string; output: string };
  caps?: { jobCap: string; maxOutputTokensPerItem: number; maxBytesPerItem: number };
  quoteTtlMs?: number;
  /** Fault injection for tests: cut the stream of this seq before its boundary. */
  truncateSeqs?: Set<number>;
  log?: (msg: string) => void;
}

interface Pending {
  seq: number;
  order: WorkOrder;
  candidate: Buffer;
  digest: string;
  tokens: number;
}

interface Session {
  id: string;
  sq: SignedQuote;
  input: string;
  payer: string;
  channel: MockChannel;
  ledger: JobLedger;
  nextSeq: number;
  pending: Pending | null;
  lastReject: { itemId: string; reason: string } | null;
  highest: Voucher | null;
  settlement: Record<string, unknown> | null;
}

class HttpError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super(typeof body === 'string' ? body : JSON.stringify(body));
    this.status = status;
    this.body = typeof body === 'string' ? { error: body } : body;
  }
}

export function createGateway(cfg: GatewayConfig) {
  const store = new GatewayStore(cfg.dbPath);
  const quotes = new Map<string, { sq: SignedQuote; input: string }>();
  const sessions = new Map<string, Session>();
  const rates = cfg.rates ?? { input: '10', output: '20' };
  const caps = cfg.caps ?? { jobCap: '6400', maxOutputTokensPerItem: 64, maxBytesPerItem: 512 };
  const log = cfg.log ?? (() => {});
  const route = (name: string) => cfg.routes.find((r) => r.name === name) ?? (() => { throw new HttpError(500, `no route ${name}`); })();

  // ---- handlers -------------------------------------------------------------
  function quote(body: any) {
    const { input, itemIds, templateRevision, templateDigest } = body ?? {};
    if (typeof input !== 'string' || !Array.isArray(itemIds) || itemIds.length === 0 || itemIds.some((x: unknown) => typeof x !== 'string')) {
      throw new HttpError(400, 'quote needs input text and itemIds');
    }
    const q: Quote = {
      v: QUOTE_VERSION,
      network: cfg.network,
      asset: cfg.asset,
      provider: cfg.provider.publicKey,
      recipient: cfg.recipient,
      routes: cfg.routes.map((r) => r.name),
      tokenizer: TOKENIZER_ID,
      templateRevision: String(templateRevision ?? ''),
      templateDigest: String(templateDigest ?? ''),
      inputDigest: sha256Hex(input),
      inputTokens: countTokens(input),
      itemIds,
      priceVersion: cfg.priceVersion ?? 'price-v1',
      rates,
      caps,
      policyVersion: POLICY_VERSION,
      retryAllowance: 1,
      nonce: randomBytes(16).toString('hex'),
      expiresAt: new Date(Date.now() + (cfg.quoteTtlMs ?? 10 * 60_000)).toISOString(),
      maxBill: '0',
    };
    q.maxBill = fmt(worstBill(q));
    if (worstBill(q) > parseAmount(caps.jobCap)) throw new HttpError(422, { error: 'scope exceeds job cap', maxBill: q.maxBill, jobCap: caps.jobCap });
    const sq = signQuote(cfg.provider, q);
    quotes.set(sq.digest, { sq, input });
    store.db.prepare('INSERT OR IGNORE INTO quotes (digest, body) VALUES (?, ?)').run(sq.digest, JSON.stringify({ sq, input }));
    log(`quote ${sq.digest.slice(0, 12)} input=${q.inputTokens} tokens, maxBill=${q.maxBill}`);
    return sq;
  }

  function openSession(body: any) {
    const { quoteDigest, payer, channel } = body ?? {};
    const qd = quotes.get(quoteDigest);
    if (!qd) throw new HttpError(404, 'unknown quote');
    if (Date.parse(qd.sq.quote.expiresAt) <= Date.now()) throw new HttpError(410, 'quote expired');
    const ch = cfg.chain.get(channel);
    if (!ch) throw new HttpError(400, 'channel not found on network');
    if (ch.payer !== payer) throw new HttpError(400, 'channel payer mismatch');
    if (ch.recipient !== cfg.recipient) throw new HttpError(400, 'channel recipient is not this provider');
    if (ch.network !== cfg.network) throw new HttpError(400, 'channel network mismatch');
    if (ch.closed) throw new HttpError(400, 'channel already closed');
    if (ch.deposit < worstBill(qd.sq.quote)) throw new HttpError(400, 'deposit below worst bill');
    for (const s of sessions.values()) if (s.channel.id === ch.id) throw new HttpError(409, 'channel already bound to a session');
    const id = `ses_${randomBytes(8).toString('hex')}`;
    const s: Session = { id, sq: qd.sq, input: qd.input, payer, channel: ch, ledger: new JobLedger(qd.sq.quote), nextSeq: 1, pending: null, lastReject: null, highest: null, settlement: null };
    sessions.set(id, s);
    store.db.prepare('INSERT INTO sessions (id, quote_digest, payer, channel, deposit) VALUES (?, ?, ?, ?, ?)').run(id, quoteDigest, payer, ch.id, fmt(ch.deposit));
    log(`session ${id} bound to ${ch.id} deposit=${fmt(ch.deposit)}`);
    return { sessionId: id, quoteDigest, seq: 0 };
  }

  function sessionOf(id: string): Session {
    const s = sessions.get(id);
    if (!s) throw new HttpError(404, 'unknown session');
    return s;
  }

  function ack(s: Session, seq: number, itemId: string, attempt: number, candidateDigest: string, verdict: string, cumulative: string): string {
    return signMessage(cfg.provider, decisionAckMessage({ session: s.id, seq, itemId, attempt, candidateDigest, verdict, cumulative }));
  }

  function decision(s: Session, body: any) {
    if (s.settlement) throw new HttpError(409, 'session closed');
    const seq = body?.seq;
    if (!Number.isSafeInteger(seq)) throw new HttpError(400, 'seq required');
    const reqDigest = digestOf(body);
    const prior = store.db.prepare('SELECT request_digest, response FROM decisions WHERE session = ? AND seq = ?').get(s.id, seq) as any;
    if (prior) {
      if (prior.request_digest === reqDigest) return JSON.parse(prior.response); // idempotent repeat
      throw new HttpError(409, `conflicting decision for seq ${seq}`);
    }
    const q = s.sq.quote;

    // seq 0: input authorization.
    if (seq === 0) {
      const amount = fmt(inputAmount(q));
      if (!body.voucher) return challenge(s, 0, amount, '__input__');
      checkVoucher(s, body.voucher, amount);
      const resp = { seq: 0, decision: 'input_authorized', cumulative: amount, ack: ack(s, 0, '__input__', 0, q.inputDigest, 'accept', amount) };
      store.tx(() => {
        store.db.prepare('INSERT INTO decisions (session, seq, request_digest, response) VALUES (?, ?, ?, ?)').run(s.id, 0, reqDigest, JSON.stringify(resp));
        store.db.prepare('UPDATE sessions SET highest_voucher = ? WHERE id = ?').run(JSON.stringify(body.voucher), s.id);
      });
      s.ledger.authorizeInput();
      s.highest = body.voucher;
      log(`input authorized ${amount}`);
      return resp;
    }

    const p = s.pending;
    if (!p || p.seq !== seq) throw new HttpError(409, `no pending candidate at seq ${seq}`);
    if (body.itemId !== p.order.itemId || body.attempt !== p.order.attempt || body.candidateDigest !== p.digest) {
      throw new HttpError(409, 'decision does not match the pending candidate');
    }
    const verdict = body.verdict;
    if (verdict !== 'accept' && verdict !== 'reject' && verdict !== 'needs_review') throw new HttpError(400, 'bad verdict');

    let cumulative: string;
    if (verdict === 'accept') {
      let preview;
      try {
        preview = s.ledger.previewAccept(p.order.itemId, p.tokens);
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
      cumulative = fmt(preview.amountAfter);
      if (!body.voucher) return challenge(s, seq, cumulative, p.order.itemId, p.tokens);
      checkVoucher(s, body.voucher, cumulative);
    } else {
      if (body.voucher) throw new HttpError(400, 'no voucher on a rejection');
      cumulative = fmt(s.ledger.total());
    }
    const outcome = s.ledger.record(p.order, verdict, p.tokens);
    const resp = {
      seq,
      itemId: p.order.itemId,
      attempt: p.order.attempt,
      decision: verdict,
      reason: body.reason ?? null,
      cumulative: fmt(outcome.amountAfter),
      itemState: outcome.itemState,
      ended: outcome.ended,
      ack: ack(s, seq, p.order.itemId, p.order.attempt, p.digest, verdict, fmt(outcome.amountAfter)),
    };
    store.tx(() => {
      store.db.prepare('INSERT INTO decisions (session, seq, request_digest, response) VALUES (?, ?, ?, ?)').run(s.id, seq, reqDigest, JSON.stringify(resp));
      if (verdict === 'accept') store.db.prepare('UPDATE sessions SET highest_voucher = ? WHERE id = ?').run(JSON.stringify(body.voucher), s.id);
    });
    if (verdict === 'accept') s.highest = body.voucher;
    if (verdict === 'reject') s.lastReject = { itemId: p.order.itemId, reason: String(body.reason ?? 'rejected') };
    s.pending = null;
    log(`seq ${seq} ${p.order.itemId}#${p.order.attempt} ${verdict} -> ${resp.cumulative}`);
    return resp;
  }

  function challenge(s: Session, seq: number, amount: string, itemId: string, tokens?: number) {
    const q = s.sq.quote;
    throw new HttpError(402, {
      challenge: { kind: 'maven-exact-v1', session: s.id, channel: s.channel.id, network: q.network, asset: q.asset.id, seq, itemId, tokens: tokens ?? q.inputTokens, amount },
    });
  }

  function checkVoucher(s: Session, v: Voucher, amount: string) {
    if (!v || v.channel !== s.channel.id) throw new HttpError(400, 'voucher channel mismatch');
    if (v.amount !== amount) throw new HttpError(400, `voucher amount ${v?.amount} != challenge ${amount}`);
    if (!verifyVoucher(s.payer, s.sq.quote.network, v)) throw new HttpError(400, 'invalid voucher signature');
    if (parseAmount(v.amount) > s.channel.deposit) throw new HttpError(400, 'voucher exceeds deposit');
  }

  async function completions(req: IncomingMessage, res: ServerResponse, body: any) {
    const s = sessionOf(body?.maven?.session);
    if (s.settlement) throw new HttpError(409, 'session closed');
    if (!s.ledger.inputAuthorized) throw new HttpError(402, 'input not authorized');
    let p = s.pending;
    if (!p) {
      const order = s.ledger.next();
      if (!order) throw new HttpError(409, { error: 'job ended', ended: s.ledger.ended });
      const source = extractSource(s.input, order.itemId);
      const prompt = order.attempt === 1 ? s.input : repairPrompt(order.itemId, source, s.lastReject?.reason ?? '');
      const text = await route(order.route).generate({ itemId: order.itemId, attempt: order.attempt, prompt });
      const candidate = Buffer.from(text, 'utf8');
      const seq = s.nextSeq++;
      p = { seq, order, candidate, digest: sha256Hex(candidate), tokens: countTokens(candidate.toString('utf8')) };
      store.db.prepare('INSERT INTO attempts (session, seq, item, attempt, route, candidate, digest, tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(s.id, seq, order.itemId, order.attempt, order.route, candidate, p.digest, p.tokens);
      s.pending = p;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    const text = p.candidate.toString('utf8');
    const id = `chatcmpl-${s.id}-${p.seq}`;
    for (let i = 0; i < text.length; i += 12) {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: `maven/${p.order.route}`, choices: [{ index: 0, delta: { content: text.slice(i, i + 12) }, finish_reason: null }] })}\n\n`);
    }
    if (cfg.truncateSeqs?.has(p.seq)) {
      cfg.truncateSeqs.delete(p.seq);
      log(`fault: truncating stream for seq ${p.seq}`);
      res.destroy();
      return;
    }
    const boundary = { session: s.id, seq: p.seq, itemId: p.order.itemId, attempt: p.order.attempt, route: p.order.route, bytes: p.candidate.byteLength, sha256: p.digest };
    res.write(`event: maven.boundary\ndata: ${JSON.stringify(boundary)}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  }

  function close(s: Session) {
    if (s.settlement) return s.settlement; // repeats return the current state
    if (s.pending) {
      log(`close: discarding undecided candidate seq ${s.pending.seq}`);
      s.pending = null;
    }
    s.ledger.abort('stopped');
    const r = s.channel.close(s.highest);
    s.settlement = {
      mode: 'mock-channel',
      channel: s.channel.id,
      network: s.channel.network,
      asset: s.sq.quote.asset.id,
      deposit: fmt(s.channel.deposit),
      withdrawn: fmt(r.withdrawn),
      refunded: fmt(r.refunded),
      txs: [...s.channel.txs],
      registry: { anchored: false, ref: null },
    };
    store.db.prepare('UPDATE sessions SET closed = ? WHERE id = ?').run(JSON.stringify(s.settlement), s.id);
    log(`close ${s.channel.id}: withdrawn ${fmt(r.withdrawn)}, refunded ${fmt(r.refunded)}`);
    return s.settlement;
  }

  /** Co-sign the final manifest only if it matches the gateway's own records. */
  function ackManifest(s: Session, m: Manifest) {
    const problems: string[] = [];
    if (m.session?.id !== s.id) problems.push('session mismatch');
    if (m.signedQuote?.digest !== s.sq.digest) problems.push('quote mismatch');
    const rows = store.db.prepare('SELECT seq, item, attempt, route, digest, tokens FROM attempts WHERE session = ? ORDER BY seq').all(s.id) as any[];
    const decided = new Map((store.db.prepare('SELECT seq, response FROM decisions WHERE session = ?').all(s.id) as any[]).map((r) => [r.seq, JSON.parse(r.response)]));
    const recorded = (m.attempts ?? []).filter((a) => a.verdict !== 'discarded');
    const mine = rows.filter((r) => decided.has(r.seq));
    if (recorded.length !== mine.length) problems.push(`attempt count ${recorded.length} != ${mine.length}`);
    recorded.forEach((a, i) => {
      const r = mine[i];
      const d = r && decided.get(r.seq);
      if (!r || a.seq !== r.seq || a.itemId !== r.item || a.attempt !== r.attempt || a.route !== r.route || a.candidateDigest !== r.digest || a.tokens !== r.tokens) problems.push(`attempt seq ${a.seq} differs`);
      else if (d.decision !== a.verdict || d.cumulative !== a.amountAfter) problems.push(`decision seq ${a.seq} differs`);
    });
    if (m.final?.amount !== fmt(s.ledger.total())) problems.push(`final ${m.final?.amount} != ${fmt(s.ledger.total())}`);
    if (s.settlement && digestOf(m.settlement) !== digestOf(s.settlement)) problems.push('settlement differs');
    if (problems.length) throw new HttpError(409, { error: 'manifest rejected', problems });
    return { signature: signMessage(cfg.provider, ackMessage(manifestDigest(m))) };
  }

  function sessionState(s: Session) {
    return {
      id: s.id,
      quoteDigest: s.sq.digest,
      channel: s.channel.id,
      lastSeq: s.nextSeq - 1,
      pending: s.pending ? { seq: s.pending.seq, itemId: s.pending.order.itemId, attempt: s.pending.order.attempt } : null,
      authorized: fmt(s.ledger.total()),
      highestVoucher: s.highest?.amount ?? null,
      accepted: [...s.ledger.accepted.keys()],
      ended: s.ledger.ended,
      payment: s.settlement ? 'settled-mock' : 'open',
      settlement: s.settlement,
    };
  }

  function receipt(s: Session) {
    const rows = store.db.prepare('SELECT seq, item, attempt, route, tokens FROM attempts WHERE session = ? ORDER BY seq').all(s.id) as any[];
    const decided = new Map((store.db.prepare('SELECT seq, response FROM decisions WHERE session = ?').all(s.id) as any[]).map((r) => [r.seq, JSON.parse(r.response)]));
    return {
      session: s.id,
      quoteDigest: s.sq.digest,
      redacted: true,
      lines: rows.map((r) => ({ seq: r.seq, itemId: r.item, attempt: r.attempt, route: r.route, tokens: r.tokens, decision: decided.get(r.seq)?.decision ?? 'undecided', cumulative: decided.get(r.seq)?.cumulative ?? null })),
      total: fmt(s.ledger.total()),
      settlement: s.settlement,
    };
  }

  // ---- routing --------------------------------------------------------------
  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const body = req.method === 'POST' ? await readJson(req) : null;
      const m = url.pathname.match(/^\/v1\/(sessions|receipts)\/([^/]+)(?:\/(decision|close|ack))?$/);
      if (req.method === 'POST' && url.pathname === '/v1/quote') return json(res, 200, quote(body));
      if (req.method === 'POST' && url.pathname === '/v1/sessions') return json(res, 200, openSession(body));
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await completions(req, res, body);
      if (m && m[1] === 'sessions') {
        const s = sessionOf(m[2]);
        if (req.method === 'GET' && !m[3]) return json(res, 200, sessionState(s));
        if (req.method === 'POST' && m[3] === 'decision') return json(res, 200, decision(s, body));
        if (req.method === 'POST' && m[3] === 'close') return json(res, 200, close(s));
        if (req.method === 'POST' && m[3] === 'ack') return json(res, 200, ackManifest(s, body));
      }
      if (m && m[1] === 'receipts' && req.method === 'GET') return json(res, 200, receipt(sessionOf(m[2])));
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof HttpError) return json(res, e.status, e.body);
      if (e instanceof LedgerError) return json(res, 409, { error: e.message });
      log(`error: ${(e as Error).stack}`);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
      else res.destroy();
    }
  });

  return { server, store, sessions };
}

function extractSource(input: string, itemId: string): string {
  const re = new RegExp(`^### ${itemId}\\n([\\s\\S]*?)(?=\\n### |$)`, 'm');
  return input.match(re)?.[1] ?? '';
}

function repairPrompt(itemId: string, source: string, reason: string): string {
  return [
    'Repair one record. Return exactly one JSON object {"id","status","evidence"}.',
    `id must be ${JSON.stringify(itemId)}. evidence must quote the final decision sentence verbatim.`,
    `The previous candidate was rejected: ${reason}`,
    `### ${itemId}`,
    source.trimEnd(),
  ].join('\n');
}

const MAX_BODY = 256 * 1024;
async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  if (n === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
