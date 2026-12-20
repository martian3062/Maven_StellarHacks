# Maven — pay for the work your agent accepts

Maven is an inference gateway for agents that turn documents into structured records. The agent agrees on a price and a set of checks, funds a payment channel, and then authorizes output charges **one accepted record at a time**. When a record fails, Maven keeps the accepted work and retries only the missing record. Every bill can be replayed and verified. See the PRD (`Maven_PRD_v2.pdf`, §§1–12).

> **Status:** the offline P0 core runs with a **mock** channel and mock generation, labeled in every manifest. On **Stellar testnet** the vendored one-way channel and factory are deployed, along with an mUSD SEP-41 token. A real channel has opened, taken two exact commitments, closed and reconciled (`npm run testnet:smoke`). The full job flow is not yet wired to testnet.

## Run it (Node ≥ 24, no dependencies)

```sh
npm install          # links workspaces only
npm test             # 18 tests: PRD §3 vectors, policy v1, 1,000 seeded sequences, e2e over HTTP
npm run demo:repair  # T3 plausible-but-wrong → rejected at no charge → repaired → T4 → close
npm run verify -- runs/repair.json   # independent checks; exit 1 on any mismatch
npm run replay -- runs/repair.json   # same attempts under stop / Maven / meter-all / batch-retry
npm run demo:happy | demo:junk | demo:guard
```

## Testnet (Stellar CLI ≥ 30, Rust with `wasm32v1-none`)

```sh
npm run setup          # keys + friendbot, mUSD issue + SAC, build/upload channel WASM, deploy factory → .maven/testnet.json
npm run testnet:smoke  # open via factory (6,400), sign 1,200 and 1,840, close, reconcile balances → runs/testnet-smoke.json
```

The first recorded smoke run: open `a20e791f…`, close `ad70e50f…`; provider +1,840, funder refund 4,560. The payer computes the commitment bytes locally (XDR map of `amount`, `channel`, `domain`=`chancmmt`, `network`) and refuses to sign unless they equal the contract's `prepare_commitment`. This is the **direct Stellar channel** path from PRD §5. `@stellar/mpp` 0.7.1 documents no veto hook before signing (`onProgress` only notifies), so Maven makes no MPP compatibility claims yet.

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

- **Testnet job flow**: the gateway and SDK still settle on `MockChannel`. Next step: swap in the Soroban channel (open via factory, commitments over `prepare_commitment` bytes, provider close) behind the same interface.
- `contracts/maven_registry` (Soroban): not started. Receipts are labeled *unanchored*.
- Independent watcher, the dead-man / funder-recovery demo (`demo:deadman`), `npm run setup`.
- `packages/decide` (Gemini Decision 2, shadow mode) and `packages/meter` (React view).
- Live generation routes; the 10 + 30 job evaluation set.
