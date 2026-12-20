// Acceptance policy v1 (PRD §2). Pure and deterministic: the payer runs it before
// authorizing, and the verifier re-runs it on the archived candidate bytes.
import { countTokens } from './tokenizer.ts';

export const POLICY_VERSION = 'acceptance-v1';
export const ALLOWED_STATUSES = ['shipped', 'scheduled', 'blocked', 'pending'] as const;
export const RECORD_FIELDS = ['id', 'status', 'evidence'] as const;

export type Verdict = 'accept' | 'reject' | 'needs_review';

export type ReasonCode =
  | 'ok'
  | 'byte_limit'
  | 'token_cap'
  | 'invalid_utf8'
  | 'malformed_json'
  | 'duplicate_key'
  | 'schema'
  | 'unexpected_id'
  | 'status_not_allowed'
  | 'source_missing'
  | 'ambiguous_source'
  | 'evidence_mismatch'
  | 'status_contradicts_evidence';

export interface PolicyLimits {
  maxBytesPerItem: number;
  maxOutputTokensPerItem: number;
}

export interface PolicyContext extends PolicyLimits {
  expectedId: string;
  openIds: readonly string[];
  /** Source text for expectedId, or null if the buyer has none. */
  source: string | null;
  allowedStatuses?: readonly string[];
}

export interface PolicyResult {
  verdict: Verdict;
  reason: ReasonCode;
  detail: string;
  tokens: number;
  bytes: number;
  record?: { id: string; status: string; evidence: string };
}

const DECISION = /Final status — ([a-z_]+)\./g;

export function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/** Extract the unique final-status decision sentence from a source. */
export function findDecision(source: string): { ok: true; sentence: string; status: string } | { ok: false; detail: string } {
  const text = normalizeLineEndings(source);
  const hits = [...text.matchAll(DECISION)];
  if (hits.length === 0) return { ok: false, detail: 'no final-status marker in source' };
  const statuses = new Set(hits.map((h) => h[1]));
  if (hits.length > 1) {
    return { ok: false, detail: `${hits.length} final-status markers (${[...statuses].join(', ')})` };
  }
  return { ok: true, sentence: hits[0][0], status: hits[0][1] };
}

export function evaluate(raw: Uint8Array, ctx: PolicyContext): PolicyResult {
  const allowed = ctx.allowedStatuses ?? ALLOWED_STATUSES;
  const bytes = raw.byteLength;
  const base = { tokens: 0, bytes };
  const reject = (reason: ReasonCode, detail: string, tokens = 0): PolicyResult => ({ verdict: 'reject', reason, detail, ...base, tokens });
  const review = (reason: ReasonCode, detail: string, tokens = 0): PolicyResult => ({ verdict: 'needs_review', reason, detail, ...base, tokens });

  // 1. Limits before parsing.
  if (bytes > ctx.maxBytesPerItem) return reject('byte_limit', `${bytes} bytes > ${ctx.maxBytesPerItem}`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw);
  } catch {
    return reject('invalid_utf8', 'candidate is not valid UTF-8');
  }
  const tokens = countTokens(text);
  if (tokens > ctx.maxOutputTokensPerItem) return reject('token_cap', `${tokens} tokens > ${ctx.maxOutputTokensPerItem}`, tokens);

  const parsed = parseFlatStringObject(text);
  if (!parsed.ok) return reject(parsed.reason, parsed.detail, tokens);
  const obj = parsed.value;
  const keys = Object.keys(obj).sort();
  if (keys.length !== 3 || keys.join(',') !== [...RECORD_FIELDS].sort().join(',')) {
    return reject('schema', `fields must be exactly ${RECORD_FIELDS.join(', ')}; got ${keys.join(', ')}`, tokens);
  }
  const record = { id: obj.id, status: obj.status, evidence: obj.evidence };
  if (record.id !== ctx.expectedId || !ctx.openIds.includes(record.id)) {
    return reject('unexpected_id', `id ${JSON.stringify(record.id)} is not the open item ${ctx.expectedId}`, tokens);
  }
  if (!allowed.includes(record.status)) return reject('status_not_allowed', `status ${JSON.stringify(record.status)}`, tokens);

  // 2/3. Evidence against the source. Missing or ambiguous sources are not repairable.
  if (ctx.source === null) return review('source_missing', `no source for ${ctx.expectedId}`, tokens);
  const decision = findDecision(ctx.source);
  if (!decision.ok) return review('ambiguous_source', decision.detail, tokens);
  if (!allowed.includes(decision.status)) return review('ambiguous_source', `source decision ${decision.status} is not an allowed status`, tokens);
  if (normalizeLineEndings(record.evidence) !== decision.sentence) {
    return reject('evidence_mismatch', `evidence ${JSON.stringify(record.evidence)} is not the decision sentence ${JSON.stringify(decision.sentence)}`, tokens);
  }
  if (record.status !== decision.status) {
    return reject('status_contradicts_evidence', `status ${record.status} contradicts final decision ${decision.status}`, tokens);
  }
  return { verdict: 'accept', reason: 'ok', detail: 'accepted', tokens, bytes, record };
}

type ParseResult =
  | { ok: true; value: Record<string, string> }
  | { ok: false; reason: 'malformed_json' | 'duplicate_key' | 'schema'; detail: string };

/**
 * Strict parser for exactly one JSON object whose values are all strings.
 * Unlike JSON.parse it detects duplicate keys, and it rejects any non-string value.
 */
export function parseFlatStringObject(text: string): ParseResult {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i])) i++;
  };
  const str = (): string | null => {
    if (text[i] !== '"') return null;
    let j = i + 1;
    while (j < text.length) {
      const c = text[j];
      if (c === '\\') j += 2;
      else if (c === '"') break;
      else if (c < ' ') return null;
      else j++;
    }
    if (j >= text.length) return null;
    try {
      const v = JSON.parse(text.slice(i, j + 1));
      i = j + 1;
      return typeof v === 'string' ? v : null;
    } catch {
      return null;
    }
  };
  const bad = (detail: string): ParseResult => ({ ok: false, reason: 'malformed_json', detail });
  const out: Record<string, string> = Object.create(null);
  ws();
  if (text[i] !== '{') return bad('expected {');
  i++;
  ws();
  if (text[i] === '}') {
    i++;
  } else {
    for (;;) {
      ws();
      const k = str();
      if (k === null) return bad(`expected string key at ${i}`);
      ws();
      if (text[i] !== ':') return bad(`expected : at ${i}`);
      i++;
      ws();
      if (text[i] !== '"') {
        // Could be valid JSON of another type; it still fails the schema.
        return { ok: false, reason: 'schema', detail: `field ${JSON.stringify(k)} is not a string` };
      }
      const v = str();
      if (v === null) return bad(`bad string value at ${i}`);
      if (Object.prototype.hasOwnProperty.call(out, k)) return { ok: false, reason: 'duplicate_key', detail: `duplicate key ${JSON.stringify(k)}` };
      out[k] = v;
      ws();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === '}') {
        i++;
        break;
      }
      return bad(`expected , or } at ${i}`);
    }
  }
  ws();
  if (i !== text.length) return bad('trailing content after object');
  return { ok: true, value: { ...out } };
}
