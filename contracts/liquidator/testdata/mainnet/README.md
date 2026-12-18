# Mainnet fork for the auction replay

Used only by `src/test/mainnet_replay.rs`.

## fixed-v2-65827839.json.gz

A ledger snapshot of Stellar mainnet at ledger 65827839 (2026-12-04 23:02:11 UTC), taken
from the history archive during an XLM liquidation cascade in Blend's FixedV2 pool:

```
stellar snapshot create --ledger 65827839 \
  --archive-url https://history.stellar.org/prd/core-live/core_live_001 \
  --network-passphrase "Public Global Stellar Network ; September 2015" \
  --rpc-url https://mainnet.sorobanrpc.com \
  --address CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD  # FixedV2 pool
  --address CCVTVW2CVA7JLH4ROQGP3CU4T3EXVCK66AZGSM4MUQPXAI4QHCZPOATS  # its oracle aggregator
  --address CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN  # Reflector
  --address CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7  # backstop v2
  --address CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU  # pool factory v2
  --address CCOQM6S7ICIUWA225O5PSJWUBEMXGFSSW2PQFO6FP4DQEKMS5DASRGRR  # emitter
  --address CAS3FL6TLZKDGGSISDBWGGPXT3NRR4DYTZD7YOD3HMYO6LTJUVGRVEAM  # comet BLND:USDC
  --address CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75  # USDC
  --address CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA  # XLM
  --address CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV  # EURC
  --address CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY  # BLND
  --out fixed-v2-65827839.json
```

That gives 67,255 entries (94 MB). They were cut down to 1,339: every entry of these
contracts except token balances, allowances, Blend positions and emission records of
accounts that play no part in the replayed auctions (the borrowers and fillers in
`fills.json`, the pool and the backstop are kept). Nothing was edited.

Two entries were added: the accounts of Circle's USDC issuer
(GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN) and EURC issuer
(GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2). The snapshot tool returned
none for them; the token contracts read only their flags when a new holder appears. They
were fetched from mainnet RPC on 2026-12-18 (`stellar ledger entry fetch account`), so
balance and sequence number are of that day; flags are 2 (revocable).

The snapshot holds no contract code. The pool's code on mainnet (hash `a41fc53d…`) is
`../blend/pool.wasm`, byte for byte. The oracle's code is not shipped: in its place the
test puts a feed returning the prices the real code returned on this fork (`price.rs`).

## fills.json

The 20 `fill_auction` events of that pool around the cascade (2026-12-03 and 2026-12-04),
read from stellar.expert: filler, borrower, percent, auction start block and the exact
d-tokens (bid) and b-tokens (lot) filled. Transaction hashes, ledgers, times and invoked
functions come from Horizon's operations of the same events. Twelve fill auctions that
were already open at the snapshot; those are replayed.

## price.rs

The pool oracle's prices on the fork, read with the real aggregator and Reflector code
(`print_real_oracle_prices`, which needs the two wasm files fetched with
`stellar contract fetch`).
