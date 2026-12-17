# Blend contracts used by the liquidator's integration tests

Compiled Blend contracts, loaded with `contractimport!` in `src/test.rs` so the tests run
our liquidator, NAV oracle and redemption desk against the same pool code as testnet.
They are test fixtures only: none of them is linked into, or deployed with, our contracts.
They were not built from this repository; the files are copied unchanged from
[blend-utils](https://github.com/blend-capital/blend-utils) (`wasm_v2/` and `wasm_v1/`,
commit `b05242df30b6b6caf9d317646f754541824a5a8b`).

| File | Contract | Source code | License | SHA-256 |
|---|---|---|---|---|
| `pool.wasm` | Blend v2 lending pool | [blend-contracts-v2](https://github.com/blend-capital/blend-contracts-v2) `pool/` | MIT | `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` |
| `backstop.wasm` | Blend v2 backstop | [blend-contracts-v2](https://github.com/blend-capital/blend-contracts-v2) `backstop/` | MIT | `c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2` |
| `pool_factory.wasm` | Blend v2 pool factory | [blend-contracts-v2](https://github.com/blend-capital/blend-contracts-v2) `pool-factory/` | MIT | `31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9` |
| `emitter.wasm` | Blend v1 emitter (reused by v2) | [blend-contracts](https://github.com/blend-capital/blend-contracts) `emitter/` | AGPL-3.0 | `438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89` |
| `comet.wasm` | Comet BLND:USDC LP (backstop token) | [comet-contracts-v1](https://github.com/CometDEX/comet-contracts-v1) | AGPL-3.0 | `8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36` |

`SHA256SUMS` holds the same hashes (`shasum -a 256 -c SHA256SUMS` checks them). Each
equals the testnet hash listed in blend-utils `testnet.contracts.json`
(`lendingPoolV2`, `backstopV2`, `poolFactoryV2`, `emitter`, `comet`).

## Licenses

- **blend-contracts-v2** is MIT (repository `LICENSE`, "Copyright (c) 2026 Blend";
  relicensed from AGPL-3.0 in commit `f0331f17`, 2026-10-26). The crates' `Cargo.toml`
  files still say `license = "AGPL-3.0"`; the repository `LICENSE` is the newer statement.
- **blend-contracts** (v1, emitter) and **comet-contracts-v1** are AGPL-3.0. The
  corresponding source is public at the links above; these binaries are redistributed
  unmodified, for testing only.
- **blend-utils**, which ships all five files, is MIT ("Copyright (c) 2023 Blend").

All rights in these contracts belong to their authors; their licenses apply to these files,
not the license of this repository.
