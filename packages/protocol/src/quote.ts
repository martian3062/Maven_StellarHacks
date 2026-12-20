// Frozen terms (PRD §5). Everything the bill depends on is bound into the quote,
// the provider signs its canonical digest, and the session binds that digest.
import { digestOf } from './canonical.ts';
import { signMessage, verifyMessage, type Identity } from './keys.ts';
import { add, fmt, mul, parseAmount, tokensToAmount } from './money.ts';
import { POLICY_VERSION } from './policy.ts';
import { TOKENIZER_ID } from './tokenizer.ts';

export const QUOTE_VERSION = 'maven-quote-v1';

export interface Asset {
  id: string; // contract ID / code:issuer on testnet, or "mock:mUSD"
  code: string;
  decimals: number;
}

export interface Quote {
  v: typeof QUOTE_VERSION;
  network: string;
  asset: Asset;
  provider: string;
  recipient: string;
  routes: string[];
  tokenizer: string;
  templateRevision: string;
  templateDigest: string;
  inputDigest: string;
  inputTokens: number;
  itemIds: string[];
  priceVersion: string;
  rates: { input: string; output: string };
  caps: { jobCap: string; maxOutputTokensPerItem: number; maxBytesPerItem: number };
  policyVersion: string;
  retryAllowance: number;
  nonce: string;
  expiresAt: string;
  maxBill: string;
}

export interface SignedQuote {
  quote: Quote;
  digest: string;
  signature: string;
}

export function inputAmount(q: Quote): bigint {
  return tokensToAmount(q.inputTokens, parseAmount(q.rates.input));
}

/** Worst accepted bill: input + every item at its token cap. */
export function worstBill(q: Pick<Quote, 'inputTokens' | 'rates' | 'caps' | 'itemIds'>): bigint {
  const input = tokensToAmount(q.inputTokens, parseAmount(q.rates.input));
  const perItem = tokensToAmount(q.caps.maxOutputTokensPerItem, parseAmount(q.rates.output));
  return add(input, mul(BigInt(q.itemIds.length), perItem));
}

export function signQuote(provider: Identity, quote: Quote): SignedQuote {
  const digest = digestOf(quote);
  return { quote, digest, signature: signMessage(provider, { domain: 'maven-quote-v1', digest }) };
}

export interface QuoteExpectations {
  providerKey: string;
  network: string;
  asset: Asset;
  recipient?: string;
  itemIds: string[];
  inputDigest: string;
  inputTokens: number;
  budget: bigint;
  now: Date;
}

/** Payer-side preflight. Any problem means: stop before funding. */
export function checkQuote(sq: SignedQuote, ex: QuoteExpectations): string[] {
  const p: string[] = [];
  const q = sq.quote;
  if (q.v !== QUOTE_VERSION) p.push(`unknown quote version ${q.v}`);
  if (digestOf(q) !== sq.digest) p.push('quote digest mismatch');
  if (q.provider !== ex.providerKey) p.push('quote is not from the pinned provider');
  if (!verifyMessage(ex.providerKey, { domain: 'maven-quote-v1', digest: sq.digest }, sq.signature)) p.push('bad provider signature');
  if (q.network !== ex.network) p.push(`network ${q.network} != ${ex.network}`);
  if (q.asset.id !== ex.asset.id || q.asset.code !== ex.asset.code) p.push('asset mismatch');
  if (q.asset.decimals !== ex.asset.decimals) p.push(`asset decimals ${q.asset.decimals} != ${ex.asset.decimals}`);
  if (ex.recipient && q.recipient !== ex.recipient) p.push('recipient mismatch');
  if (q.tokenizer !== TOKENIZER_ID) p.push(`tokenizer ${q.tokenizer} not supported`);
  if (q.policyVersion !== POLICY_VERSION) p.push(`policy ${q.policyVersion} not supported`);
  if (q.itemIds.join('|') !== ex.itemIds.join('|')) p.push('item IDs or order differ from the task');
  if (new Set(q.itemIds).size !== q.itemIds.length) p.push('duplicate item IDs');
  if (q.inputDigest !== ex.inputDigest) p.push('input digest mismatch');
  if (q.inputTokens !== ex.inputTokens) p.push(`input tokens ${q.inputTokens} != local count ${ex.inputTokens}`);
  if (q.retryAllowance < 0 || q.retryAllowance > 1) p.push('retry allowance outside P0 bounds');
  if (!(q.routes.length >= 1 && q.routes.length <= 2)) p.push('unexpected route list');
  if (Date.parse(q.expiresAt) <= ex.now.getTime()) p.push('quote expired');
  try {
    const worst = worstBill(q);
    const cap = parseAmount(q.caps.jobCap);
    if (fmt(worst) !== q.maxBill) p.push(`maxBill ${q.maxBill} != recomputed ${fmt(worst)}`);
    if (worst > cap) p.push(`worst bill ${fmt(worst)} exceeds job cap ${fmt(cap)}`);
    if (worst > ex.budget) p.push(`worst bill ${fmt(worst)} exceeds budget ${fmt(ex.budget)}: decline or request a smaller scope`);
  } catch (e) {
    p.push(`bad amounts: ${(e as Error).message}`);
  }
  return p;
}
