// The replayable evidence bundle (PRD §6).
import { digestOf } from './canonical.ts';
import type { Voucher } from './channel.ts';
import type { ReasonCode, Verdict } from './policy.ts';
import type { SignedQuote } from './quote.ts';
import type { JobEnd } from './ledger.ts';

export const MANIFEST_VERSION = 'maven-manifest-v1';

export interface AttemptRecord {
  seq: number;
  itemId: string;
  attempt: number;
  route: string;
  candidateB64: string; // raw candidate bytes; published only for synthetic fixtures
  candidateDigest: string;
  bytes: number;
  tokens: number;
  verdict: Verdict | 'discarded';
  reason: ReasonCode | 'stream_incomplete';
  amountBefore: string;
  amountAfter: string;
  voucher: Voucher | null;
  providerAck: string; // gateway signature over the decision
}

export interface Settlement {
  mode: 'mock-channel' | 'stellar-testnet';
  channel: string;
  network: string;
  asset: string;
  deposit: string;
  withdrawn: string;
  refunded: string;
  txs: string[];
  registry: { anchored: boolean; ref: string | null };
}

export interface ManifestCore {
  v: typeof MANIFEST_VERSION;
  fixture: string;
  scenario: string;
  generation: 'mock' | 'live';
  signedQuote: SignedQuote;
  session: { id: string; channel: string; payer: string; deposit: string };
  input: { tokens: number; amount: string; voucher: Voucher; providerAck: string };
  attempts: AttemptRecord[];
  final: { amount: string; acceptedIds: string[]; ended: JobEnd | null };
  settlement: Settlement | null;
}

export interface Manifest extends ManifestCore {
  acks: { payer: string | null; provider: string | null };
}

export function manifestDigest(m: ManifestCore | Manifest): string {
  const { acks: _ignored, ...core } = m as Manifest;
  return digestOf(core);
}

export function ackMessage(digest: string) {
  return { domain: 'maven-manifest-ack-v1', digest };
}

export function decisionAckMessage(a: { session: string; seq: number; itemId: string; attempt: number; candidateDigest: string; verdict: string; cumulative: string }) {
  return { domain: 'maven-decision-ack-v1', ...a };
}
