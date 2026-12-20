import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, parseFlatStringObject } from '../src/index.ts';

const T3 = 'Expected to ship today. Migration failed in staging.\r\nFinal status — blocked.\n';
const ctx = (over = {}) => ({ expectedId: 'T3', openIds: ['T3', 'T4'], source: T3, maxBytesPerItem: 512, maxOutputTokensPerItem: 64, ...over });
const run = (s: string, over = {}) => evaluate(new TextEncoder().encode(s), ctx(over));

test('the plausible T3 answer is rejected; the repair is accepted', () => {
  const bad = run('{"id":"T3","status":"shipped","evidence":"Expected to ship today."}');
  assert.equal(bad.verdict, 'reject');
  assert.equal(bad.reason, 'evidence_mismatch');
  assert.equal(run('{"id":"T3","status":"shipped","evidence":"Final status — blocked."}').reason, 'status_contradicts_evidence');
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"Final status — blocked."}').verdict, 'accept');
});

test('changing only the evidence in the source flips the decision', () => {
  const rec = '{"id":"T3","status":"blocked","evidence":"Final status — blocked."}';
  const edited = T3.replace('blocked', 'shipped');
  assert.equal(run(rec, { source: edited }).verdict, 'reject');
  assert.equal(run(rec, { source: T3 }).verdict, 'accept');
});

test('structural checks', () => {
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"Final status — blocked.","evidence":"x"}').reason, 'duplicate_key');
  assert.equal(run('{"id":"T3","status":"blocked"}').reason, 'schema');
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"Final status — blocked.","x":"y"}').reason, 'schema');
  assert.equal(run('{"id":"T3","status":1,"evidence":"x"}').reason, 'schema');
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"Final status — blocked."} {}').reason, 'malformed_json');
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"Final status — blocked."').reason, 'malformed_json');
  assert.equal(run('{"id":"T4","status":"pending","evidence":"Final status — pending."}').reason, 'unexpected_id');
  assert.equal(run('{"id":"T1","status":"shipped","evidence":"Final status — shipped."}', { expectedId: 'T1' }).reason, 'unexpected_id');
  assert.equal(run('{"id":"T3","status":"done","evidence":"Final status — blocked."}').reason, 'status_not_allowed');
  assert.equal(evaluate(new Uint8Array([0x7b, 0xff, 0x7d]), ctx()).reason, 'invalid_utf8');
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"' + 'a '.repeat(300) + '"}').reason, 'byte_limit');
  assert.equal(run('{"id":"T3","status":"blocked","evidence":"' + 'a '.repeat(80) + '"}').reason, 'token_cap');
});

test('missing or ambiguous sources need review, never a retry', () => {
  const rec = '{"id":"T3","status":"blocked","evidence":"Final status — blocked."}';
  assert.equal(run(rec, { source: null }).verdict, 'needs_review');
  assert.equal(run(rec, { source: 'no decision here' }).verdict, 'needs_review');
  const two = run(rec, { source: 'Final status — blocked.\nFinal status — shipped.' });
  assert.equal(two.verdict, 'needs_review');
  assert.equal(two.reason, 'ambiguous_source');
});

test('flat parser handles escapes and rejects nesting', () => {
  const r = parseFlatStringObject(' {"a":"x\\"y","b":"\\u00e9"} ');
  assert.ok(r.ok && r.value.a === 'x"y' && r.value.b === 'é');
  assert.equal(parseFlatStringObject('{"a":{"b":"c"}}').ok, false);
  assert.equal(parseFlatStringObject('[]').ok, false);
});
