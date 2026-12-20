// Checked integer money. All amounts are base units held as bigint and
// serialized as decimal strings. Bounds follow Soroban's i128.
export const I128_MAX = (1n << 127n) - 1n;

export class MoneyError extends Error {}

export function parseAmount(s: unknown): bigint {
  if (typeof s !== 'string' || !/^(0|[1-9][0-9]*)$/.test(s)) {
    throw new MoneyError(`amount must be a non-negative decimal string, got ${JSON.stringify(s)}`);
  }
  const v = BigInt(s);
  if (v > I128_MAX) throw new MoneyError('amount exceeds i128');
  return v;
}

export function fmt(v: bigint): string {
  check(v);
  return v.toString(10);
}

function check(v: bigint): bigint {
  if (v < 0n) throw new MoneyError('negative amount');
  if (v > I128_MAX) throw new MoneyError('amount overflow');
  return v;
}

export function add(a: bigint, b: bigint): bigint {
  return check(check(a) + check(b));
}

export function sub(a: bigint, b: bigint): bigint {
  return check(check(a) - check(b));
}

export function mul(a: bigint, b: bigint): bigint {
  return check(check(a) * check(b));
}

export function tokensToAmount(tokens: number, rate: bigint): bigint {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new MoneyError(`bad token count ${tokens}`);
  return mul(BigInt(tokens), rate);
}

/** Display helper: 3920 -> "3,920". Never used for serialization. */
export function pretty(v: bigint | string): string {
  return BigInt(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
