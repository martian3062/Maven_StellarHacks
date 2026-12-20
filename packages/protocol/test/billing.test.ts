import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, fmt, generateIdentity, JobLedger, LedgerError, MoneyError, parseAmount, signQuote, checkQuote, worstBill, type Quote } from '../src/index.ts';

function prdQuote(over: Partial<Quote> = {}): Quote {
  return {
    v: 'maven-quote-v1', network: 'mock-testnet', asset: { id: 'mock:mUSD', code: 'mUSD', decimals: 7 },
    provider: '00'.repeat(32), recipient: 'r', routes: ['primary', 'repair'], tokenizer: 'maven-lex-v1',
    templateRevision: 't', templateDigest: 'd', inputDigest: 'i', inputTokens: 120, itemIds: ['T1', 'T2', 'T3', 'T4'],
    priceVersion: 'price-v1', rates: { input: '10', output: '20' }, caps: { jobCap: '6400', maxOutputTokensPerItem: 64, maxBytesPerItem: 512 },
    policyVersion: 'acceptance-v1', retryAllowance: 1, nonce: 'n', expiresAt: '2999-01-01T00:00:00Z', maxBill: '6320', ...over,
  };
}

test('PRD §3 worked example reproduces exactly', () => {
  const L = new JobLedger(prdQuote());
  assert.equal(fmt(L.authorizeInput()), '1200');
  const steps: [string, number, 'accept' | 'reject', string][] = [
    ['T1', 32, 'accept', '1840'], ['T2', 40, 'accept', '2640'], ['T3', 44, 'reject', '2640'], ['T3', 36, 'accept', '3360'], ['T4', 28, 'accept', '3920'],
  ];
  for (const [id, tok, v, total] of steps) {
    const o = L.next()!;
    assert.equal(o.itemId, id);
    assert.equal(fmt(L.record(o, v, tok).amountAfter), total);
  }
  assert.equal(L.next(), null);
  assert.equal(L.ended, 'complete');
  assert.equal(fmt(6400n - L.total()), '2480'); // funder refund
  assert.equal(1200 + 180 * 20, 4800); // meter-all comparison
});

test('worst bill: 6,320 fits 6,400; a 6,000 budget is declined', () => {
  assert.equal(fmt(worstBill(prdQuote())), '6320');
  const provider = generateIdentity();
  const sq = signQuote(provider, prdQuote({ provider: provider.publicKey }));
  const base = { providerKey: provider.publicKey, network: 'mock-testnet', asset: { id: 'mock:mUSD', code: 'mUSD', decimals: 7 }, itemIds: ['T1', 'T2', 'T3', 'T4'], inputDigest: 'i', inputTokens: 120, now: new Date() };
  assert.deepEqual(checkQuote(sq, { ...base, budget: 6400n }), []);
  assert.ok(checkQuote(sq, { ...base, budget: 6000n }).some((p) => p.includes('exceeds budget')));
  assert.ok(checkQuote(sq, { ...base, budget: 6400n, asset: { ...base.asset, decimals: 6 } }).some((p) => p.includes('decimals')));
  assert.ok(checkQuote(sq, { ...base, budget: 6400n, providerKey: generateIdentity().publicKey }).length > 0);
  const tampered = { ...sq, quote: { ...sq.quote, rates: { input: '10', output: '21' } } };
  assert.ok(checkQuote(tampered, { ...base, budget: 9999n }).some((p) => p.includes('digest')));
});

test('second failure ends the job with partial results', () => {
  const L = new JobLedger(prdQuote());
  L.authorizeInput();
  L.record(L.next()!, 'accept', 32);
  L.record(L.next()!, 'reject', 44);
  const o = L.next()!;
  assert.deepEqual([o.itemId, o.attempt, o.route], ['T2', 2, 'repair']);
  const r = L.record(o, 'reject', 44);
  assert.equal(r.ended, 'retry_exhausted');
  assert.equal(fmt(L.total()), '1840');
  assert.equal(L.next(), null);
});

test('needs_review spends no retry and charges nothing', () => {
  const L = new JobLedger(prdQuote());
  L.authorizeInput();
  const r = L.record(L.next()!, 'needs_review', 30);
  assert.equal(r.charge, 0n);
  assert.equal(L.retriesUsed, 0);
  assert.equal(L.next()!.itemId, 'T2');
});

test('ledger refuses out-of-order, duplicate and over-cap accepts', () => {
  const L = new JobLedger(prdQuote());
  L.authorizeInput();
  assert.throws(() => L.record({ itemId: 'T2', attempt: 1, route: 'primary' }, 'accept', 10), LedgerError);
  assert.throws(() => L.previewAccept('T1', 65), LedgerError);
  L.record(L.next()!, 'accept', 10);
  assert.throws(() => L.previewAccept('T1', 10), LedgerError);
  const tight = new JobLedger(prdQuote({ caps: { jobCap: '1500', maxOutputTokensPerItem: 64, maxBytesPerItem: 512 } }));
  tight.authorizeInput();
  assert.throws(() => tight.record(tight.next()!, 'accept', 16), LedgerError); // 1200 + 320 > 1500
});

test('money is checked and serialized as decimal strings', () => {
  assert.throws(() => parseAmount('01'), MoneyError);
  assert.throws(() => parseAmount('-1'), MoneyError);
  assert.throws(() => parseAmount(5 as unknown as string), MoneyError);
  assert.throws(() => parseAmount((1n << 127n).toString()), MoneyError);
  assert.throws(() => canonicalize({ a: 1.5 }), TypeError);
  assert.equal(canonicalize({ b: '2', a: [1, null, true] }), '{"a":[1,null,true],"b":"2"}');
});

// Release gate: zero cap breaches, duplicate charges or arithmetic mismatches across 1,000 seeded sequences.
test('1,000 seeded event sequences keep the accounting invariants', () => {
  let seed = 0x5eed;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let run = 0; run < 1000; run++) {
    const n = 1 + Math.floor(rnd() * 6);
    const ids = Array.from({ length: n }, (_, i) => `I${i}`);
    const q = prdQuote({ itemIds: ids, inputTokens: Math.floor(rnd() * 200), retryAllowance: rnd() < 0.8 ? 1 : 0, caps: { jobCap: String(2000 + Math.floor(rnd() * 8000)), maxOutputTokensPerItem: 64, maxBytesPerItem: 512 } });
    const L = new JobLedger(q);
    if (BigInt(q.inputTokens) * 10n > BigInt(q.caps.jobCap)) continue;
    L.authorizeInput();
    const paid = new Map<string, number>();
    let vouchers: bigint[] = [L.total()];
    for (let o = L.next(); o; o = L.next()) {
      const r = rnd();
      const verdict = r < 0.6 ? 'accept' : r < 0.9 ? 'reject' : 'needs_review';
      const tokens = Math.floor(rnd() * 64) + 1;
      let out;
      try {
        out = L.record(o, verdict, tokens);
      } catch (e) {
        assert.ok(e instanceof LedgerError && /cap/.test(e.message), `unexpected ${e}`);
        break; // a payer would stop here; the cap holds
      }
      if (verdict === 'accept') {
        assert.ok(!paid.has(o.itemId), 'duplicate item charge');
        paid.set(o.itemId, tokens);
        assert.equal(out.charge, BigInt(tokens) * 20n);
        vouchers.push(out.amountAfter);
      } else assert.equal(out.charge, 0n);
    }
    const expected = BigInt(q.inputTokens) * 10n + [...paid.values()].reduce((a, t) => a + BigInt(t) * 20n, 0n);
    assert.equal(L.total(), expected, 'arithmetic mismatch');
    assert.ok(L.total() <= BigInt(q.caps.jobCap), 'cap breach');
    for (let i = 1; i < vouchers.length; i++) assert.ok(vouchers[i] > vouchers[i - 1], 'non-monotonic commitment');
    assert.equal(vouchers.at(-1), L.total(), 'highest commitment != total');
  }
});
