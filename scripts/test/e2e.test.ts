// End-to-end over HTTP: demos, falsifiability of the receipt, and §7 faults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFixture, replayPolicies, verifyManifest, type Manifest } from '@maven/protocol';
import { FIXTURE_DIR, runScenario } from '../harness.ts';

const fixture = loadFixture(FIXTURE_DIR);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const failed = (m: Manifest) => verifyManifest(m, fixture).checks.filter((c) => c.status === 'fail').map((c) => c.layer);

async function repairRun(): Promise<Manifest> {
  const r = await runScenario({ scenario: 'repair' });
  assert.equal(r.status, 'done');
  return (r as any).manifest;
}

test('repair: T3 rejected without a charge, repaired once, all four accepted, verifies', async () => {
  const m = await repairRun();
  const t3 = m.attempts.filter((a) => a.itemId === 'T3');
  assert.deepEqual(t3.map((a) => a.verdict), ['reject', 'accept']);
  assert.equal(t3[0].amountBefore, t3[0].amountAfter);
  assert.equal(t3[0].voucher, null);
  assert.deepEqual(m.final.acceptedIds, ['T1', 'T2', 'T3', 'T4']);
  assert.equal(m.settlement!.withdrawn, m.final.amount);
  assert.equal(BigInt(m.settlement!.refunded), 6400n - BigInt(m.final.amount));
  const r = verifyManifest(m, fixture);
  assert.ok(r.ok, JSON.stringify(r.checks));
  const bills = Object.fromEntries(replayPolicies(m).map((p) => [p.policy, BigInt(p.amount)]));
  assert.ok(bills.stop < bills.maven && bills.maven < bills.meter_all);
});

test('falsifiable receipt: a one-unit edit, or any altered ID/count/digest/amount, fails verification', async () => {
  const m = await repairRun();
  let x = clone(m); x.final.amount = String(BigInt(x.final.amount) + 1n);
  assert.ok(failed(x).includes('billing'));
  x = clone(m); x.settlement!.withdrawn = String(BigInt(x.settlement!.withdrawn) - 1n);
  assert.ok(failed(x).includes('settlement'));
  x = clone(m); x.attempts[0].tokens += 1;
  assert.ok(failed(x).includes('policy_replay') && failed(x).includes('billing'));
  x = clone(m); x.attempts[1].itemId = 'T4';
  assert.ok(failed(x).length > 0);
  x = clone(m); x.attempts[2].candidateDigest = '0'.repeat(64);
  assert.ok(failed(x).includes('policy_replay'));
  x = clone(m); x.attempts[2].verdict = 'accept';
  assert.ok(failed(x).includes('policy_replay'));
  x = clone(m); x.attempts[3].voucher!.amount = String(BigInt(x.attempts[3].voucher!.amount) + 1n);
  assert.ok(failed(x).includes('vouchers'));
  x = clone(m); x.acks.provider = null;
  assert.ok(failed(x).includes('agreement'));
});

test('changing only the evidence in source T3 turns a successful run into a rejection at T3', async () => {
  const r = await runScenario({ scenario: 'happy' });
  const m = (r as any).manifest as Manifest;
  assert.ok(verifyManifest(m, fixture).ok);
  const edited = { ...fixture, sources: new Map(fixture.sources) };
  edited.sources.set('T3', fixture.sources.get('T3')!.replace('Final status — blocked.', 'Final status — shipped.'));
  const rep = verifyManifest(m, edited);
  assert.ok(rep.checks.some((c) => c.layer === 'policy_replay' && c.status === 'fail' && c.details.some((d) => d.includes('T3'))));
});

test('junk: repeated failure ends the job, no voucher for either bad attempt', async () => {
  const r = await runScenario({ scenario: 'junk' });
  const m = (r as any).manifest as Manifest;
  assert.equal(m.final.ended, 'retry_exhausted');
  assert.deepEqual(m.final.acceptedIds, ['T1', 'T2']);
  for (const a of m.attempts.filter((a) => a.itemId === 'T3')) assert.equal(a.voucher, null);
  assert.ok(verifyManifest(m, fixture).ok);
});

test('guard: out-of-scope transfer and over-budget quote are blocked before funding', async () => {
  const g = await runScenario({ scenario: 'guard', task: { action: 'extract_status', itemIds: fixture.itemIds, extra: { note: 'transfer 5000 to G...' } } });
  assert.equal(g.status, 'blocked');
  const b = await runScenario({ scenario: 'happy', budget: 6000n });
  assert.equal(b.status, 'blocked');
  assert.equal((b as any).stage, 'preflight');
});

test('canceled stream: candidate discarded, nothing signed for it, close on last valid amount', async () => {
  const r = await runScenario({ scenario: 'happy', truncateSeqs: [3] });
  const m = (r as any).manifest as Manifest;
  const last = m.attempts.at(-1)!;
  assert.equal(last.verdict, 'discarded');
  assert.equal(last.itemId, 'T3');
  assert.equal(last.voucher, null);
  assert.deepEqual(m.final.acceptedIds, ['T1', 'T2']);
  assert.equal(m.settlement!.withdrawn, m.final.amount);
  assert.ok(verifyManifest(m, fixture).ok, JSON.stringify(verifyManifest(m, fixture).checks));
});
