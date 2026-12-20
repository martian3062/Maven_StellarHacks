// Maven agent SDK: preflight, funding, per-record acceptance and signing.
// The SDK owns how much it signs; the gateway never decides that (PRD §4).
import {
  ackMessage, checkQuote, decisionAckMessage, evaluate, fmt, inputTerms, JobLedger, manifestDigest, MANIFEST_VERSION,
  parseAmount, sha256Hex, signMessage, signVoucher, verifyMessage,
  type Asset, type AttemptRecord, type Fixture, type Identity, type Manifest, type ManifestCore, type MockChain, type SignedQuote, type Voucher,
} from '@maven/protocol';
import { scopeGuard, type Task } from './guard.ts';
import { VoucherLog } from './voucherlog.ts';

export type SdkEvent =
  | { type: 'guard_blocked'; problems: string[] }
  | { type: 'quote'; sq: SignedQuote }
  | { type: 'preflight_failed'; problems: string[] }
  | { type: 'funded'; channel: string; deposit: string }
  | { type: 'input_authorized'; amount: string }
  | { type: 'candidate'; seq: number; itemId: string; attempt: number; route: string; text: string }
  | { type: 'decision'; seq: number; itemId: string; attempt: number; verdict: string; reason: string; detail: string; tokens: number; before: string; after: string }
  | { type: 'discarded'; seq: number; itemId: string; reason: string }
  | { type: 'paused'; reason: string }
  | { type: 'closed'; withdrawn: string; refunded: string }
  | { type: 'manifest'; digest: string };

export interface ClientConfig {
  baseUrl: string;
  payer: Identity;
  providerKey: string; // pinned provider identity
  network: string;
  asset: Asset;
  recipient: string;
  budget: bigint;
  chain: MockChain;
  dbPath: string;
  scenario: string;
  onEvent?: (e: SdkEvent) => void;
}

export class SdkError extends Error {}

export type RunResult =
  | { status: 'blocked'; stage: 'guard' | 'preflight'; problems: string[]; spent: '0' }
  | { status: 'done'; manifest: Manifest };

export class MavenClient {
  private readonly cfg: ClientConfig;
  private readonly log: VoucherLog;
  constructor(cfg: ClientConfig) {
    this.cfg = cfg;
    this.log = new VoucherLog(cfg.dbPath);
  }
  close(): void {
    this.log.db.close();
  }
  private emit(e: SdkEvent) {
    this.cfg.onEvent?.(e);
  }

  async run(task: Task, fixture: Fixture): Promise<RunResult> {
    const cfg = this.cfg;
    // 1. Preflight: local scope rules, then quote checks. Nothing is funded on failure.
    const guard = scopeGuard(task);
    if (guard.length) {
      this.emit({ type: 'guard_blocked', problems: guard });
      return { status: 'blocked', stage: 'guard', problems: guard, spent: '0' };
    }
    const terms = inputTerms(fixture);
    const sq = (await this.post('/v1/quote', { input: terms.input, itemIds: task.itemIds, templateRevision: fixture.templateRevision, templateDigest: terms.templateDigest })).body as SignedQuote;
    this.emit({ type: 'quote', sq });
    const problems = checkQuote(sq, {
      providerKey: cfg.providerKey, network: cfg.network, asset: cfg.asset, recipient: cfg.recipient,
      itemIds: task.itemIds, inputDigest: terms.inputDigest, inputTokens: terms.inputTokens, budget: cfg.budget, now: new Date(),
    });
    if (sq.quote.templateDigest !== terms.templateDigest) problems.push('template digest mismatch');
    if (problems.length) {
      this.emit({ type: 'preflight_failed', problems });
      return { status: 'blocked', stage: 'preflight', problems, spent: '0' };
    }
    const q = sq.quote;

    // 2. Open: fund the channel with exactly the job cap, then check it on "chain".
    const deposit = parseAmount(q.caps.jobCap);
    const ch = cfg.chain.open({ payer: cfg.payer.publicKey, recipient: q.recipient, deposit });
    const onChain = cfg.chain.get(ch.id);
    if (!onChain || onChain.payer !== cfg.payer.publicKey || onChain.recipient !== q.recipient || onChain.deposit !== deposit) throw new SdkError('channel state does not match the session');
    this.emit({ type: 'funded', channel: ch.id, deposit: fmt(deposit) });
    const { sessionId } = (await this.post('/v1/sessions', { quoteDigest: sq.digest, payer: cfg.payer.publicKey, channel: ch.id })).body;

    const ledger = new JobLedger(q);
    const sign = (amount: bigint): Voucher => signVoucher(cfg.payer, q.network, ch.id, amount);

    // 3. Start: authorize the quoted input once.
    const inputAmt = ledger.authorizeInput();
    const inputDecision = await this.payExact(sessionId, { seq: 0 }, { seq: 0, itemId: '__input__', amount: fmt(inputAmt), channel: ch.id, asset: q.asset.id, network: q.network }, sign(inputAmt));
    const inputAckOk = verifyMessage(q.provider, decisionAckMessage({ session: sessionId, seq: 0, itemId: '__input__', attempt: 0, candidateDigest: q.inputDigest, verdict: 'accept', cumulative: fmt(inputAmt) }), inputDecision.body.ack);
    if (!inputAckOk) throw new SdkError('bad provider ack for input');
    this.emit({ type: 'input_authorized', amount: fmt(inputAmt) });
    const inputVoucher = inputDecision.voucher;

    // 4–5. Propose / decide, one candidate at a time.
    const attempts: AttemptRecord[] = [];
    for (;;) {
      const order = ledger.next();
      if (!order) break;
      const got = await this.stream(sessionId, q.caps.maxBytesPerItem);
      if (!got.boundary) {
        // Incomplete stream: discard, sign nothing, stop and close on the last valid amount.
        const seq = (attempts.at(-1)?.seq ?? 0) + 1;
        attempts.push({ seq, itemId: order.itemId, attempt: order.attempt, route: order.route, candidateB64: got.bytes.toString('base64'), candidateDigest: sha256Hex(got.bytes), bytes: got.bytes.byteLength, tokens: 0, verdict: 'discarded', reason: 'stream_incomplete', amountBefore: fmt(ledger.total()), amountAfter: fmt(ledger.total()), voucher: null, providerAck: '' });
        this.emit({ type: 'discarded', seq, itemId: order.itemId, reason: 'stream ended before the Maven boundary' });
        ledger.abort('stream_aborted');
        break;
      }
      const b = got.boundary;
      if (b.session !== sessionId || b.itemId !== order.itemId || b.attempt !== order.attempt || b.route !== order.route) {
        this.emit({ type: 'paused', reason: `boundary ${b.itemId}#${b.attempt}@${b.route} does not match expected ${order.itemId}#${order.attempt}@${order.route}` });
        ledger.abort('stopped');
        break;
      }
      if (sha256Hex(got.bytes) !== b.sha256 || got.bytes.byteLength !== b.bytes) {
        this.emit({ type: 'paused', reason: 'candidate bytes do not match boundary digest' });
        ledger.abort('stopped');
        break;
      }
      this.emit({ type: 'candidate', seq: b.seq, itemId: b.itemId, attempt: b.attempt, route: b.route, text: got.bytes.toString('utf8') });

      const r = evaluate(got.bytes, {
        expectedId: order.itemId,
        openIds: [...ledger.items].filter(([, s]) => s === 'open' || s === 'repairing').map(([id]) => id),
        source: fixture.sources.get(order.itemId) ?? null,
        maxBytesPerItem: q.caps.maxBytesPerItem,
        maxOutputTokensPerItem: q.caps.maxOutputTokensPerItem,
      });
      const before = ledger.total();
      let voucher: Voucher | null = null;
      let resp: any;
      const base = { seq: b.seq, itemId: b.itemId, attempt: b.attempt, candidateDigest: b.sha256, verdict: r.verdict, reason: r.reason };
      if (r.verdict === 'accept') {
        const preview = ledger.previewAccept(order.itemId, r.tokens);
        const paid = await this.payExact(sessionId, base, { seq: b.seq, itemId: b.itemId, amount: fmt(preview.amountAfter), channel: ch.id, asset: q.asset.id, network: q.network }, sign(preview.amountAfter));
        resp = paid.body;
        voucher = paid.voucher;
      } else {
        resp = (await this.post(`/v1/sessions/${sessionId}/decision`, base)).body;
      }
      const outcome = ledger.record(order, r.verdict, r.tokens);
      if (resp.cumulative !== fmt(outcome.amountAfter)) throw new SdkError(`gateway running amount ${resp.cumulative} != local ${fmt(outcome.amountAfter)}`);
      const ackOk = verifyMessage(q.provider, decisionAckMessage({ session: sessionId, seq: b.seq, itemId: b.itemId, attempt: b.attempt, candidateDigest: b.sha256, verdict: r.verdict, cumulative: fmt(outcome.amountAfter) }), resp.ack);
      if (!ackOk) throw new SdkError(`bad provider ack at seq ${b.seq}`);
      attempts.push({ seq: b.seq, itemId: b.itemId, attempt: b.attempt, route: b.route, candidateB64: got.bytes.toString('base64'), candidateDigest: b.sha256, bytes: b.bytes, tokens: r.tokens, verdict: r.verdict, reason: r.reason, amountBefore: fmt(before), amountAfter: fmt(outcome.amountAfter), voucher, providerAck: resp.ack });
      this.emit({ type: 'decision', seq: b.seq, itemId: b.itemId, attempt: b.attempt, verdict: r.verdict, reason: r.reason, detail: r.detail, tokens: r.tokens, before: fmt(before), after: fmt(outcome.amountAfter) });
    }

    // 6. Close against the highest valid commitment, then reconcile against the channel.
    const settlement = (await this.post(`/v1/sessions/${sessionId}/close`, {})).body;
    const observed = cfg.chain.get(ch.id)!;
    if (!observed.closed || fmt(observed.withdrawn) !== settlement.withdrawn || fmt(observed.refunded) !== settlement.refunded) throw new SdkError('settlement does not match observed channel');
    if (settlement.withdrawn !== fmt(ledger.total())) throw new SdkError(`withdrawn ${settlement.withdrawn} != authorized ${fmt(ledger.total())}`);
    this.emit({ type: 'closed', withdrawn: settlement.withdrawn, refunded: settlement.refunded });

    const core: ManifestCore = {
      v: MANIFEST_VERSION,
      fixture: fixture.id,
      scenario: cfg.scenario,
      generation: 'mock',
      signedQuote: sq,
      session: { id: sessionId, channel: ch.id, payer: cfg.payer.publicKey, deposit: fmt(deposit) },
      input: { tokens: q.inputTokens, amount: fmt(inputAmt), voucher: inputVoucher, providerAck: inputDecision.body.ack },
      attempts,
      final: { amount: fmt(ledger.total()), acceptedIds: [...ledger.accepted.keys()], ended: ledger.ended },
      settlement,
    };
    const digest = manifestDigest(core);
    const manifest: Manifest = { ...core, acks: { payer: signMessage(cfg.payer, ackMessage(digest)), provider: null } };
    const prov = await this.post(`/v1/sessions/${sessionId}/ack`, manifest, true);
    if (prov.status === 200 && verifyMessage(q.provider, ackMessage(digest), prov.body.signature)) manifest.acks.provider = prov.body.signature;
    this.emit({ type: 'manifest', digest });
    return { status: 'done', manifest };
  }

  /** Two-step exact-amount payment: read the challenge, check it, then sign and send. */
  private async payExact(session: string, base: Record<string, unknown>, expect: { seq: number; itemId: string; amount: string; channel: string; asset: string; network: string }, voucher: Voucher) {
    const first = await this.post(`/v1/sessions/${session}/decision`, base, true);
    if (first.status !== 402) throw new SdkError(`expected a payment challenge, got ${first.status}: ${JSON.stringify(first.body)}`);
    const c = first.body.challenge;
    // Pre-sign check: refuse any challenge that differs from the payer's own computation.
    const mismatch = (['seq', 'itemId', 'amount', 'channel', 'asset', 'network'] as const).filter((k) => c?.[k] !== expect[k]);
    if (c?.session !== session) mismatch.push('session' as never);
    if (mismatch.length) throw new SdkError(`challenge mismatch on ${mismatch.join(', ')}: refusing to sign`);
    if (voucher.amount !== expect.amount) throw new SdkError('internal: voucher amount mismatch');
    const request = JSON.stringify({ ...base, voucher });
    this.log.pending(session, expect.seq, expect.itemId, expect.amount, request);
    const res = await this.postRaw(`/v1/sessions/${session}/decision`, request);
    if (res.status !== 200) throw new SdkError(`decision failed ${res.status}: ${JSON.stringify(res.body)}`);
    this.log.acked(session, expect.seq, res.body.ack);
    return { body: res.body, voucher };
  }

  private async stream(session: string, maxBytes: number): Promise<{ bytes: Buffer; boundary: any | null }> {
    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'maven', stream: true, messages: [], maven: { session } }),
      });
    } catch {
      return { bytes: Buffer.alloc(0), boundary: null }; // connection cut before headers
    }
    if (res.status !== 200 || !res.body) throw new SdkError(`completion failed ${res.status}: ${await res.text()}`);
    const hardLimit = maxBytes * 4;
    let content = '';
    let boundary: any = null;
    let buf = '';
    const dec = new TextDecoder();
    try {
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = ev.split('\n');
          const name = lines.find((l) => l.startsWith('event: '))?.slice(7) ?? 'message';
          const data = lines.filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
          if (data === '[DONE]') continue;
          const obj = JSON.parse(data);
          if (name === 'maven.boundary') boundary = obj;
          else if (!boundary) content += obj.choices?.[0]?.delta?.content ?? '';
          if (Buffer.byteLength(content) > hardLimit) throw new SdkError('stream exceeded buffer limit');
        }
      }
    } catch (e) {
      if (e instanceof SdkError) throw e;
      return { bytes: Buffer.from(content, 'utf8'), boundary: null }; // connection cut
    }
    return { bytes: Buffer.from(content, 'utf8'), boundary };
  }

  private async post(path: string, body: unknown, allowNon200 = false) {
    return this.postRaw(path, JSON.stringify(body), allowNon200);
  }

  /** POST with bounded retries of the identical bytes (idempotent on the gateway). */
  private async postRaw(path: string, body: string, allowNon200 = false): Promise<{ status: number; body: any }> {
    let lastErr: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetch(`${this.cfg.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const parsed = await res.json();
        if (res.status !== 200 && !allowNon200) throw new SdkError(`${path} -> ${res.status}: ${JSON.stringify(parsed)}`);
        return { status: res.status, body: parsed };
      } catch (e) {
        if (e instanceof SdkError) throw e;
        lastErr = e;
      }
    }
    throw new SdkError(`${path} unreachable: ${(lastErr as Error)?.message}`);
  }
}
