# Vendored upstream contracts

| Contract | Source | Pinned revision |
|---|---|---|
| one-way channel + channel factory | https://github.com/stellar-experimental/one-way-channel (Apache-2.0, experimental, unaudited) | `25dea1b303495a7a4184af7605bbb7671ff08da6` |

`npm run setup` clones it here at that revision, builds it with `stellar contract build`, uploads the channel WASM and deploys the factory on testnet.

Build outputs at this revision (stellar CLI 30.1.0, rustc 1.99.1, target `wasm32v1-none`):

- `channel.wasm`: sha256 `123abea65f082a0edf0a9f7ad73f171ae55920fda29cde97446d606ce965ef01` (also the on-chain WASM hash)
- `channel_factory.wasm`: sha256 `ec5fe7938e0710024d6e7cac20beeec491adb8e88e5036c0699974531758d858`

Testnet deployment (20 Dec 2026): factory `CDEN36NASXT5FM2LWZPQ5JDCLJF2AFA2MXSUN5M6CKPRVGN3AXUHN3J5`, mUSD SAC `CA7G3NOLRJ5OQFCRGSA2UPS2NRTQHJFO7ZBA2FGUMG4XCDEUO6A7U3XM`.
