// Read-only replay of a recorded run under alternative billing policies (PRD §1, §9).
// Only the "maven" row describes money that moved; the others are simulations.
import { add, fmt, parseAmount, tokensToAmount } from './money.ts';
import { inputAmount } from './quote.ts';
import type { Manifest } from './manifest.ts';

export interface PolicyBill {
  policy: string;
  label: string;
  completedRows: number;
  amount: string;
  simulated: boolean;
  modeled: boolean;
  note: string;
}

export function replayPolicies(m: Manifest): PolicyBill[] {
  const q = m.signedQuote.quote;
  const out = parseAmount(q.rates.output);
  const input = inputAmount(q);
  const attempts = m.attempts.filter((a) => a.verdict !== 'discarded');

  // Stop at the first error: pay input + accepted rows before the first non-accept.
  let stop = input;
  let stopRows = 0;
  for (const a of attempts) {
    if (a.verdict !== 'accept') break;
    stop = add(stop, tokensToAmount(a.tokens, out));
    stopRows++;
  }

  // Maven: input + distinct accepted rows (from the same attempts).
  let maven = input;
  const acc = new Set<string>();
  for (const a of attempts) {
    if (a.verdict === 'accept' && !acc.has(a.itemId)) {
      acc.add(a.itemId);
      maven = add(maven, tokensToAmount(a.tokens, out));
    }
  }

  // A: meter all output — every generated token of every attempt.
  let meterAll = input;
  for (const a of attempts) meterAll = add(meterAll, tokensToAmount(a.tokens, out));

  // B: retry the batch (modeled): pass 1 = every first attempt; on any failure,
  // pass 2 re-buys input and every item again, using the accepted candidate's size.
  const firsts = attempts.filter((a) => a.attempt === 1);
  const failedFirst = firsts.some((a) => a.verdict !== 'accept');
  let batch = input;
  for (const a of firsts) batch = add(batch, tokensToAmount(a.tokens, out));
  if (failedFirst) {
    batch = add(batch, input);
    for (const id of q.itemIds) {
      const best = attempts.filter((a) => a.itemId === id).sort((x, y) => (x.verdict === 'accept' ? -1 : 0) - (y.verdict === 'accept' ? -1 : 0))[0];
      if (best) batch = add(batch, tokensToAmount(best.tokens, out));
    }
  }

  return [
    { policy: 'stop', label: 'Stop at the first error', completedRows: stopRows, amount: fmt(stop), simulated: true, modeled: false, note: 'same recorded attempts' },
    { policy: 'maven', label: 'C · Maven (pay accepted work)', completedRows: acc.size, amount: fmt(maven), simulated: false, modeled: false, note: 'the bill this run authorized' },
    { policy: 'meter_all', label: 'A · Meter all output', completedRows: acc.size, amount: fmt(meterAll), simulated: true, modeled: false, note: 'same recorded attempts' },
    { policy: 'retry_batch', label: 'B · Retry the batch', completedRows: acc.size, amount: fmt(batch), simulated: true, modeled: true, note: failedFirst ? 'second batch modeled, not recorded' : 'no failure; one batch' },
  ];
}
