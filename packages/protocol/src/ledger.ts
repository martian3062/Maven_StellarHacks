// The job state machine shared by the SDK, the gateway, replay and the verifier.
// Totals are always recomputed from the frozen quote and the set of distinct
// accepted IDs; vouchers are never summed (PRD §3).
import { add, parseAmount, tokensToAmount } from './money.ts';
import type { Verdict } from './policy.ts';
import { inputAmount, type Quote } from './quote.ts';

export type ItemState = 'open' | 'repairing' | 'accepted' | 'needs_review' | 'failed';
export type JobEnd = 'complete' | 'retry_exhausted' | 'stream_aborted' | 'cap_reached' | 'stopped';

export interface WorkOrder {
  itemId: string;
  attempt: number;
  route: string;
}

export interface Outcome {
  amountBefore: bigint;
  amountAfter: bigint;
  charge: bigint;
  itemState: ItemState;
  ended: JobEnd | null;
}

export class LedgerError extends Error {}

export class JobLedger {
  readonly quote: Quote;
  readonly items = new Map<string, ItemState>();
  readonly accepted = new Map<string, number>(); // itemId -> accepted tokens
  readonly attempts = new Map<string, number>();
  retriesUsed = 0;
  inputAuthorized = false;
  ended: JobEnd | null = null;
  private readonly inRate: bigint;
  private readonly outRate: bigint;
  private readonly cap: bigint;

  constructor(quote: Quote) {
    this.quote = quote;
    for (const id of quote.itemIds) {
      if (this.items.has(id)) throw new LedgerError(`duplicate item ${id}`);
      this.items.set(id, 'open');
    }
    this.inRate = parseAmount(quote.rates.input);
    this.outRate = parseAmount(quote.rates.output);
    this.cap = parseAmount(quote.caps.jobCap);
  }

  /** Authorized total, recomputed from scratch. */
  total(): bigint {
    let t = this.inputAuthorized ? inputAmount(this.quote) : 0n;
    for (const tokens of this.accepted.values()) t = add(t, tokensToAmount(tokens, this.outRate));
    return t;
  }

  authorizeInput(): bigint {
    if (this.inputAuthorized) throw new LedgerError('input already authorized');
    const amt = inputAmount(this.quote);
    if (amt > this.cap) throw new LedgerError('input exceeds cap');
    this.inputAuthorized = true;
    return amt;
  }

  /** The next unit of work, or null when the job is over. Block k+1 waits for k. */
  next(): WorkOrder | null {
    if (this.ended) return null;
    if (!this.inputAuthorized) throw new LedgerError('input not authorized');
    for (const id of this.quote.itemIds) {
      const s = this.items.get(id)!;
      if (s === 'open' || s === 'repairing') {
        const attempt = (this.attempts.get(id) ?? 0) + 1;
        return { itemId: id, attempt, route: attempt === 1 ? this.quote.routes[0] : this.quote.routes[this.quote.routes.length - 1] };
      }
    }
    this.ended = 'complete';
    return null;
  }

  /** What an accept would charge, without mutating. Used to check a challenge before signing. */
  previewAccept(itemId: string, tokens: number): { amountBefore: bigint; amountAfter: bigint } {
    const s = this.items.get(itemId);
    if (s !== 'open' && s !== 'repairing') throw new LedgerError(`${itemId} is not open (${s})`);
    if (this.accepted.has(itemId)) throw new LedgerError(`${itemId} already accepted`);
    if (tokens > this.quote.caps.maxOutputTokensPerItem) throw new LedgerError(`${itemId} over token cap`);
    const before = this.total();
    const after = add(before, tokensToAmount(tokens, this.outRate));
    if (after > this.cap) throw new LedgerError(`accepting ${itemId} would exceed job cap`);
    return { amountBefore: before, amountAfter: after };
  }

  /** Apply a decision for the pending work order. */
  record(order: WorkOrder, verdict: Verdict, tokens: number): Outcome {
    const expected = this.next();
    if (!expected || expected.itemId !== order.itemId || expected.attempt !== order.attempt) {
      throw new LedgerError(`out-of-order decision ${order.itemId}#${order.attempt}; expected ${expected ? `${expected.itemId}#${expected.attempt}` : 'none'}`);
    }
    this.attempts.set(order.itemId, order.attempt);
    const before = this.total();
    let state: ItemState;
    if (verdict === 'accept') {
      this.previewAccept(order.itemId, tokens);
      this.accepted.set(order.itemId, tokens);
      state = 'accepted';
    } else if (verdict === 'needs_review') {
      state = 'needs_review';
    } else if (order.attempt === 1 && this.retriesUsed < this.quote.retryAllowance) {
      this.retriesUsed++;
      state = 'repairing';
    } else {
      state = 'failed';
      this.ended = 'retry_exhausted';
    }
    this.items.set(order.itemId, state);
    const after = this.total();
    if (!this.ended) this.next(); // marks completion
    return { amountBefore: before, amountAfter: after, charge: after - before, itemState: state, ended: this.ended };
  }

  abort(reason: JobEnd): void {
    if (!this.ended) this.ended = reason;
  }
}
