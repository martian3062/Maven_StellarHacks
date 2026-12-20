# Maven — pay for the work your agent accepts

Maven is an inference gateway for agents that turn documents into structured records. The agent agrees on a price and a set of checks, funds a payment channel, and then authorizes output charges **one accepted record at a time**. When a record fails, Maven keeps the accepted work and retries only the missing record. Every bill can be replayed and verified. See the PRD (`Maven_PRD_v2.pdf`, §§1–12).

> **Status: offline P0 core.** Generation and the payment channel are **mocked** and labeled that way in every manifest. Stellar testnet, the Soroban registry, MPP and the watcher are not built yet (see *Not done yet*).

## Run it (Node ≥ 24, no dependencies)

```sh
npm install          # links workspaces only
npm test             # 18 tests: PRD §3 vectors, policy v1, 1,000 seeded sequences, e2e over HTTP
npm run demo:repair  # T3 plausible-but-wrong → rejected at no charge → repaired → T4 → close
npm run verify -- runs/repair.json   # independent checks; exit 1 on any mismatch
npm run replay -- runs/repair.json   # same attempts under stop / Maven / meter-all / batch-retry
npm run demo:happy | demo:junk | demo:guard
```

## What works

| PRD | Implemented |
|---|---|
| §2 Acceptance policy v1 | Byte and token caps checked before parsing, strict UTF-8, duplicate-key-safe flat JSON parser, exact schema, open-ID check, a verbatim final-decision sentence and status match. Missing or ambiguous source → `needs_review` (no retry) |
| §3 Billing | Checked bigint math with decimal-string serialization. Totals are recomputed from the frozen quote plus the distinct accepted IDs, never by summing vouchers. A worst-bill preflight declines a 6,000 budget. The worked example reproduces exactly (1,200 → 3,920; refund 2,480) |
| §4 Protocol | Preflight → fund → input authorization → one candidate in flight → decide → close. One repair per job; a second failure ends the job with partial results |
| §5 Interface | `POST /v1/quote`, `/v1/sessions`, `/v1/chat/completions` (SSE + `maven.boundary` event with seq and sha256), `/v1/sessions/{id}/decision` (two-step exact-amount challenge, checked **before** the SDK signs), `GET /v1/sessions/{id}`, `POST …/close` (idempotent), `POST …/ack`, `GET /v1/receipts/{id}` (redacted) |
| §6 Evidence | Canonical-JSON manifest; layers checked separately: terms, policy replay, billing, vouchers, two-party agreement, settlement, registry. Reports `unverified` where nothing was observed |
| §7 Durability | SQLite per actor. The payer logs the exact voucher before sending. Decisions are idempotent (an identical repeat returns the stored ack; a changed request at the same seq → 409). A canceled stream is discarded and nothing is signed for it |
| §9 Gates | Accounting gate (1,000 seeded sequences); evidence gate (an altered ID, count, amount or digest fails) |

The fixture's token counts come from the pinned billing tokenizer `maven-lex-v1`, so demo totals are **measured** (input 108 tok → 1,080; each record 29 tok). They differ from the PRD's illustrative 120/32/40/… numbers, which are reproduced in `packages/protocol/test/billing.test.ts`.

## Layout

```
packages/protocol   canonical JSON, money, tokenizer, policy v1, quote, ledger, mock channel, manifest, replay, verify
packages/gateway    HTTP/SSE gateway, SQLite store, two named mock routes
packages/agent-sdk  scope guard, preflight, challenge check, voucher log, MavenClient
fixtures/release-v1 synthetic sources, template, scenarios (labels kept separate from generation input)
scripts             demo / verify / replay CLIs, e2e tests
```

## Not done yet (honest list)

- **Stellar testnet channel + MPP**: `MockChannel` stands in for the one-way channel. Rust, `stellar` CLI and the MPP client are not installed on this machine yet. If MPP can't do the pre-sign check, fall back to the "direct Stellar channel" path (PRD §5).
- `contracts/maven_registry` (Soroban): not started. Receipts are labeled *unanchored*.
- Independent watcher, the dead-man / funder-recovery demo (`demo:deadman`), `npm run setup`.
- `packages/decide` (Gemini Decision 2, shadow mode) and `packages/meter` (React view).
- Live generation routes; the 10 + 30 job evaluation set.
