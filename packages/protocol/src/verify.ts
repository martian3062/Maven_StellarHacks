// Independent verifier (PRD §6). Each layer reports pass / fail / unverified
// separately. Acceptance is never inferred from a transfer alone.
import { digestOf, sha256Hex } from './canonical.ts';
import { verifyVoucher } from './channel.ts';
import { inputTerms, type Fixture } from './fixture.ts';
import { verifyMessage } from './keys.ts';
import { JobLedger, LedgerError } from './ledger.ts';
import { ackMessage, decisionAckMessage, manifestDigest, MANIFEST_VERSION, type Manifest } from './manifest.ts';
import { fmt, parseAmount, sub } from './money.ts';
import { evaluate } from './policy.ts';
import { inputAmount, worstBill } from './quote.ts';

export type CheckStatus = 'pass' | 'fail' | 'unverified';

export interface CheckResult {
  layer: 'terms' | 'policy_replay' | 'billing' | 'vouchers' | 'agreement' | 'settlement' | 'registry';
  status: CheckStatus;
  details: string[];
}

export interface VerifyReport {
  ok: boolean; // no layer failed
  checks: CheckResult[];
}

export function verifyManifest(m: Manifest, fixture: Fixture | null): VerifyReport {
  const checks: CheckResult[] = [];
  const sq = m.signedQuote;
  const q = sq.quote;

  // Terms
  {
    const d: string[] = [];
    if (m.v !== MANIFEST_VERSION) d.push(`unknown manifest version ${m.v}`);
    if (digestOf(q) !== sq.digest) d.push('quote digest does not match quote');
    if (!verifyMessage(q.provider, { domain: 'maven-quote-v1', digest: sq.digest }, sq.signature)) d.push('provider quote signature invalid');
    try {
      const worst = worstBill(q);
      if (fmt(worst) !== q.maxBill) d.push(`maxBill ${q.maxBill} != reconstructed ${fmt(worst)}`);
      if (worst > parseAmount(q.caps.jobCap)) d.push('worst bill exceeds job cap');
      if (parseAmount(m.session.deposit) < worst) d.push('deposit below worst bill');
    } catch (e) {
      d.push(`amounts: ${(e as Error).message}`);
    }
    if (fixture) {
      const t = inputTerms(fixture);
      if (t.inputDigest !== q.inputDigest) d.push('fixture input digest != quoted input digest');
      if (t.inputTokens !== q.inputTokens) d.push(`fixture input tokens ${t.inputTokens} != quoted ${q.inputTokens}`);
      if (t.templateDigest !== q.templateDigest) d.push('template digest mismatch');
    }
    checks.push({ layer: 'terms', status: d.length ? 'fail' : 'pass', details: d.length ? d : ['provider signature, maximum bill and input digest reconstructed'] });
  }

  // Policy replay: recompute each verdict from the candidate bytes and the public source.
  {
    const d: string[] = [];
    let unverified = false;
    if (!fixture) {
      unverified = true;
      d.push('fixture sources unavailable: verdicts not recomputed');
    } else {
      const open = new Set(q.itemIds);
      const acceptedOnce = new Set<string>();
      for (const a of m.attempts) {
        const raw = Buffer.from(a.candidateB64, 'base64');
        if (sha256Hex(raw) !== a.candidateDigest) d.push(`seq ${a.seq}: candidate digest mismatch`);
        if (raw.byteLength !== a.bytes) d.push(`seq ${a.seq}: byte count ${a.bytes} != ${raw.byteLength}`);
        if (a.verdict === 'discarded') continue;
        const r = evaluate(raw, {
          expectedId: a.itemId,
          openIds: [...open],
          source: fixture.sources.get(a.itemId) ?? null,
          maxBytesPerItem: q.caps.maxBytesPerItem,
          maxOutputTokensPerItem: q.caps.maxOutputTokensPerItem,
        });
        if (r.verdict !== a.verdict || r.reason !== a.reason) d.push(`seq ${a.seq} ${a.itemId}#${a.attempt}: recorded ${a.verdict}/${a.reason}, recomputed ${r.verdict}/${r.reason}`);
        if (r.tokens !== a.tokens && r.reason !== 'byte_limit' && r.reason !== 'invalid_utf8') d.push(`seq ${a.seq}: token count ${a.tokens} != recomputed ${r.tokens}`);
        if (a.verdict === 'accept') {
          if (acceptedOnce.has(a.itemId)) d.push(`${a.itemId} accepted twice`);
          acceptedOnce.add(a.itemId);
          open.delete(a.itemId);
        }
      }
    }
    checks.push({ layer: 'policy_replay', status: d.some((x) => !x.startsWith('fixture')) ? 'fail' : unverified ? 'unverified' : 'pass', details: d.length ? d : [`${m.attempts.length} attempts recomputed from public fixture`] });
  }

  // Billing: drive a fresh ledger through the recorded decisions.
  {
    const d: string[] = [];
    try {
      const ledger = new JobLedger(q);
      const inAmt = ledger.authorizeInput();
      if (fmt(inAmt) !== m.input.amount) d.push(`input amount ${m.input.amount} != ${fmt(inAmt)}`);
      if (m.input.tokens !== q.inputTokens) d.push('input tokens differ from quote');
      for (const a of m.attempts) {
        const order = ledger.next();
        if (!order) {
          d.push(`seq ${a.seq}: attempt after job ended`);
          break;
        }
        if (a.verdict === 'discarded') {
          ledger.abort('stream_aborted');
          if (a.amountBefore !== a.amountAfter) d.push(`seq ${a.seq}: discarded attempt changed amount`);
          continue;
        }
        if (order.itemId !== a.itemId || order.attempt !== a.attempt || order.route !== a.route) {
          d.push(`seq ${a.seq}: recorded ${a.itemId}#${a.attempt}@${a.route}, expected ${order.itemId}#${order.attempt}@${order.route}`);
        }
        const o = ledger.record({ itemId: a.itemId, attempt: a.attempt, route: a.route }, a.verdict, a.tokens);
        if (fmt(o.amountBefore) !== a.amountBefore || fmt(o.amountAfter) !== a.amountAfter) {
          d.push(`seq ${a.seq}: recorded ${a.amountBefore}->${a.amountAfter}, computed ${fmt(o.amountBefore)}->${fmt(o.amountAfter)}`);
        }
      }
      const total = fmt(ledger.total());
      if (total !== m.final.amount) d.push(`final amount ${m.final.amount} != computed ${total}`);
      const ids = [...ledger.accepted.keys()].sort().join(',');
      if (ids !== [...m.final.acceptedIds].sort().join(',')) d.push(`accepted IDs ${m.final.acceptedIds} != computed ${ids}`);
    } catch (e) {
      d.push(e instanceof LedgerError ? `ledger: ${e.message}` : `error: ${(e as Error).message}`);
    }
    checks.push({ layer: 'billing', status: d.length ? 'fail' : 'pass', details: d.length ? d : [`bill ${m.final.amount} recomputed from quote and accepted IDs`] });
  }

  // Vouchers: every commitment signed by the payer; amounts monotonic; highest == final.
  {
    const d: string[] = [];
    const vs = [m.input.voucher, ...m.attempts.flatMap((a) => (a.voucher ? [a.voucher] : []))];
    let prev = -1n;
    for (const v of vs) {
      if (v.channel !== m.session.channel) d.push(`voucher for foreign channel ${v.channel}`);
      if (!verifyVoucher(m.session.payer, q.network, v)) d.push(`invalid payer signature on voucher ${v.amount}`);
      const amt = parseAmount(v.amount);
      if (amt <= prev) d.push(`voucher ${v.amount} does not increase`);
      prev = amt;
    }
    if (fmt(inputAmount(q)) !== m.input.voucher.amount) d.push('input voucher amount != quoted input');
    const inAck = decisionAckMessage({ session: m.session.id, seq: 0, itemId: '__input__', attempt: 0, candidateDigest: q.inputDigest, verdict: 'accept', cumulative: m.input.amount });
    if (!verifyMessage(q.provider, inAck, m.input.providerAck)) d.push('provider input ack invalid');
    for (const a of m.attempts) {
      if (a.verdict === 'accept' && (!a.voucher || a.voucher.amount !== a.amountAfter)) d.push(`seq ${a.seq}: accepted without matching voucher`);
      if (a.verdict !== 'accept' && a.voucher) d.push(`seq ${a.seq}: voucher issued for non-accepted attempt`);
      if (a.verdict === 'discarded') continue;
      const ack = decisionAckMessage({ session: m.session.id, seq: a.seq, itemId: a.itemId, attempt: a.attempt, candidateDigest: a.candidateDigest, verdict: a.verdict, cumulative: a.amountAfter });
      if (!verifyMessage(q.provider, ack, a.providerAck)) d.push(`seq ${a.seq}: provider decision ack invalid`);
    }
    if (prev.toString() !== m.final.amount) d.push(`highest voucher ${prev} != final ${m.final.amount}`);
    checks.push({ layer: 'vouchers', status: d.length ? 'fail' : 'pass', details: d.length ? d : [`${vs.length} commitments verified; highest = ${m.final.amount}`] });
  }

  // Agreement: both parties acknowledged this exact manifest.
  {
    const d: string[] = [];
    const digest = manifestDigest(m);
    if (!m.acks.payer) d.push('payer acknowledgment missing');
    else if (!verifyMessage(m.session.payer, ackMessage(digest), m.acks.payer)) d.push('payer acknowledgment does not match manifest');
    if (!m.acks.provider) d.push('provider acknowledgment missing');
    else if (!verifyMessage(q.provider, ackMessage(digest), m.acks.provider)) d.push('provider acknowledgment does not match manifest');
    checks.push({ layer: 'agreement', status: d.length ? 'fail' : 'pass', details: d.length ? d : [`both parties signed manifest ${digest.slice(0, 16)}…`] });
  }

  // Settlement: observed movements vs the bill.
  {
    const s = m.settlement;
    const d: string[] = [];
    if (!s) {
      checks.push({ layer: 'settlement', status: 'unverified', details: ['no settlement recorded'] });
    } else {
      try {
        const dep = parseAmount(s.deposit);
        if (s.deposit !== m.session.deposit) d.push('settlement deposit differs from session');
        if (s.withdrawn !== m.final.amount) d.push(`withdrawn ${s.withdrawn} != bill ${m.final.amount}`);
        if (s.refunded !== fmt(sub(dep, parseAmount(s.withdrawn)))) d.push(`refund ${s.refunded} != deposit - withdrawn`);
      } catch (e) {
        d.push((e as Error).message);
      }
      if (d.length) checks.push({ layer: 'settlement', status: 'fail', details: d });
      else if (s.mode === 'mock-channel') checks.push({ layer: 'settlement', status: 'unverified', details: [`mock channel: withdrawn ${s.withdrawn}, refunded ${s.refunded} reconcile locally; no ledger observation`] });
      else checks.push({ layer: 'settlement', status: 'pass', details: [`ledger withdrawal ${s.withdrawn} and refund ${s.refunded} reconcile`] });
      checks.push({ layer: 'registry', status: s.registry.anchored ? 'pass' : 'unverified', details: [s.registry.anchored ? `anchored ${s.registry.ref}` : 'unanchored: local manifest only'] });
    }
  }

  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}
