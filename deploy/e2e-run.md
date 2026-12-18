# End-to-end run on testnet

Started 2026-12-18T14:59:14.792Z, finished 2026-12-18T15:30:05.778Z. Produced by `services/scripts/e2e.js` against the addresses in `deploy/testnet.json`. Amounts in tokens (7 decimals). Each scenario uses fresh accounts and starts from NAV $1.

## After: our liquidator (authorized by the TBILL issuer)

NAV written down to $0.9. The keeper opened the auction and liquidated on its own. Keeper: server (stellar-do, systemd unit tbill-keeper).

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| borrower | new account GDY254… (friendbot) | — |  |
| borrower | trustlines TBILL + TUSD | [`267e20a75e…`](https://stellar.expert/explorer/testnet/tx/267e20a75e308876181dc29b97117dd3a3927b0085fc4ce93ecec6eb4d6b54ad) | 6316462 |
| TBILL issuer | authorize the borrower | [`8af8b3e0bc…`](https://stellar.expert/explorer/testnet/tx/8af8b3e0bce39a66c2066b197d90820bb5363dfc930a0603520cf519bd364356) | 6316463 |
| TBILL issuer | mint 10,000 TBILL to the borrower | [`d4c2691024…`](https://stellar.expert/explorer/testnet/tx/d4c26910244cff3f9a090092812b38f3080b95faa5c999511e58a36c3e629710) | 6316464 |
| borrower | supply 10,000 TBILL, borrow 8,400 tUSD | [`93e240ad17…`](https://stellar.expert/explorer/testnet/tx/93e240ad17baeab7be3d5dbefd3b26a8c71b272c725625278007a7e09ba03d6c) | 6316465 |
| oracle admin | admin_set_nav 0.9 | [`036bda61d1…`](https://stellar.expert/explorer/testnet/tx/036bda61d1839b1951757541232b17e734376d6f963b35e7d7abbd3d197ee653) | 6316466 |
| keeper | new_auction 96% on the borrower | [`14c12e68df…`](https://stellar.expert/explorer/testnet/tx/14c12e68dfadebfd2892451f4d0be37e56229f50cff84a38a7ac4ebcb5b77383) | 6316476 |
| keeper → liquidator | liquidate: fill + repay + withdraw + redeem at desk | [`34688292bb…`](https://stellar.expert/explorer/testnet/tx/34688292bbf31144b4273bb85d6364aa42bdb596cd3ea4769e02257b32b24ec9) | 6316667 |

Liquidation 189 ledgers into the auction: spent **8,400.002473 tUSD**, seized **9,500 TBILL**, desk paid **8,507.25 tUSD**, profit **107.247527 tUSD**.

| Balance after | TBILL | tUSD |
|---|---|---|
| Borrower GDY254… (wallet) | 0 | 8,400 |
| Liquidator contract | 0 (before 0) | 200,332.447042 (before 200,225.199515) |
| Redemption desk | 29,450 (before 19,950) | 232,134.775 (before 240,642.025) |

Liquidator positions left in the pool: `{"collateral":{},"liabilities":{},"supply":{}}`

## Before: an outsider without the issuer's authorization

NAV written down to $0.9. The outsider filled 150 ledgers into the auction.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| oracle admin | restore NAV $1 (admin_set_nav) | [`697624fa41…`](https://stellar.expert/explorer/testnet/tx/697624fa41eee8d219644d4161cebe25d447e253b67ff46f1fb7004eda936917) | 6316668 |
| borrower | new account GBA4W4… (friendbot) | — |  |
| borrower | trustlines TBILL + TUSD | [`8f2b4a00d7…`](https://stellar.expert/explorer/testnet/tx/8f2b4a00d7c070090c31d021d4a8886c69efecb161606f3c371317d477c45756) | 6316670 |
| TBILL issuer | authorize the borrower | [`d464338b15…`](https://stellar.expert/explorer/testnet/tx/d464338b15be55372ed1c9f30c6e0f09ad41a4d0757edd4210411ee8bb687f4a) | 6316671 |
| TBILL issuer | mint 1,000 TBILL to the borrower | [`a29370ab97…`](https://stellar.expert/explorer/testnet/tx/a29370ab97724fc1059c6fffcb60c8d137f9a0c4b59b3ad7c904b4f3bd2a4fb2) | 6316672 |
| borrower | supply 1,000 TBILL, borrow 840 tUSD | [`8c40d32395…`](https://stellar.expert/explorer/testnet/tx/8c40d323956491b783a82418bb0029f5508406f2e56076042ac626a53d93930d) | 6316673 |
| outsider | new account GB2KY3… (friendbot) | — |  |
| outsider | trustlines TBILL + TUSD | [`aa340a836c…`](https://stellar.expert/explorer/testnet/tx/aa340a836c75800d2dd212dbc56f161dcf46ab35d00a46688dffa543d65dcbad) | 6316675 |
| tUSD issuer | mint 2,000 tUSD to the outsider | [`a2ffb78f75…`](https://stellar.expert/explorer/testnet/tx/a2ffb78f75cab3fc5a2549817b9f506c71d5fe1c5b337f8707cb9003907e8581) | 6316676 |
| oracle admin | admin_set_nav 0.9 | [`7ba1ed1cc9…`](https://stellar.expert/explorer/testnet/tx/7ba1ed1cc90f6826a2292cd871f8c641371b7a387bd58d2105d2202926fcd055) | 6316677 |
| outsider | new_auction 100% on the borrower | [`2dd3a4fd26…`](https://stellar.expert/explorer/testnet/tx/2dd3a4fd268d5ecc147276f0fda2e0c6a0f2ab0e04fdab78af183062b8aed1f0) | 6316678 |
| outsider | fill + repay + withdraw TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — |  |
| outsider | fill + repay (Blend accepts) | [`c3489abb19…`](https://stellar.expert/explorer/testnet/tx/c3489abb19ce7af7fc9ee1d440f8304a7a30d453705daf88c68473926ac99931) | 6316829 |
| outsider | withdraw the 750 TBILL it bought (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — |  |

| Balance after | TBILL in wallet | tUSD | TBILL left in the pool (b-tokens) |
|---|---|---|---|
| Outsider GB2KY3… | 0 | 1,159.9998174 | 750 |

The outsider paid the debt and owns the collateral on paper, but cannot take it out of the pool. It can still borrow against it: it holds an economic position in TBILL the issuer never approved.

## Issuer freezes the pool

Recorded in an earlier run (2026-12-17T18:18:35.576Z), against the same contracts.

The TBILL issuer revokes the pool's authorization. The keeper, holding the pool admin key, puts the pool on ice so nobody can borrow against collateral that cannot be liquidated; repaying still works. When the issuer restores the authorization the keeper reactivates the pool.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| borrower | new account GBLVXZ… (friendbot) | — |  |
| borrower | trustlines TBILL + TUSD | [`1138ef942a…`](https://stellar.expert/explorer/testnet/tx/1138ef942a9e41bd314328c420491f2074460a1d0a036ec4c394c9416a2cadb5) | 6301574 |
| TBILL issuer | authorize the borrower | [`20c930e42b…`](https://stellar.expert/explorer/testnet/tx/20c930e42be6bdaaa26e33b2829596348acc3da1004acaed7b0332209708e19a) | 6301575 |
| TBILL issuer | mint 2,000 TBILL to the borrower | [`e4ad9312ce…`](https://stellar.expert/explorer/testnet/tx/e4ad9312ce285433eeedccea04daa027c38ffb7fdb4850325b8ad6c9e0da65a0) | 6301576 |
| borrower | supply 2,000 TBILL, borrow 500 tUSD | [`144ad0d3bc…`](https://stellar.expert/explorer/testnet/tx/144ad0d3bc82ab3f1c87ba87be179f35b9db13f1771ac23441562a5cd2f7c5fd) | 6301577 |
| TBILL issuer | mint 100 TBILL to the borrower | [`8717451d78…`](https://stellar.expert/explorer/testnet/tx/8717451d78e79d1430313f42eed4f1af0f8691329503e3472fd41b8c13500b48) | 6301578 |
| TBILL issuer | freeze the pool: set_authorized(pool, false) | [`b559b5864f…`](https://stellar.expert/explorer/testnet/tx/b559b5864fb7e566879f769a24c0def2909e152c499c1e257a96fee1b7682be1) | 6301579 |
| keeper (pool guardian) | sees the freeze: set_status(2), pool on ice | [`24ba437342…`](https://stellar.expert/explorer/testnet/tx/24ba43734205572c6b6c08c619aef77bd6c78f7542e904bb97fe65fb6c5fc570) |  |
| borrower | deposit 100 TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — |  |
| borrower | withdraw 100 TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — |  |
| borrower | borrow 100 tUSD (simulated)<br>→ refused: `Error(Contract, #1206) InvalidPoolStatus: the pool is on ice` | — |  |
| borrower | repay 100 tUSD (simulated)<br>→ succeeds | — |  |
| borrower | repay 100 tUSD while frozen | [`bd934a9883…`](https://stellar.expert/explorer/testnet/tx/bd934a98833d7dd98623092f6431dcdb83474e60d2da6951635a4a6561dcb1d0) | 6301588 |
| TBILL issuer | lift the freeze: set_authorized(pool, true) | [`943342145e…`](https://stellar.expert/explorer/testnet/tx/943342145ed81e3cacb34a90ec83f33dd424e98c5ae36015f861d2425d35793e) | 6301589 |
| keeper (pool guardian) | sees the freeze lifted: set_status(0), pool active | [`a9ce4fd1e7…`](https://stellar.expert/explorer/testnet/tx/a9ce4fd1e7c7c74748a830acaf58b056c96919d3d99eb726bda290b61f044c20) |  |
| tUSD issuer | mint 1.0000108 tUSD to the borrower for interest | [`8426a79a7e…`](https://stellar.expert/explorer/testnet/tx/8426a79a7e6586d24e53e7ae00ad8653f32ef77ae87f9e774d0fa137782a787a) | 6301592 |
| borrower | repay all and withdraw all TBILL after the freeze | [`a6f4c3ace8…`](https://stellar.expert/explorer/testnet/tx/a6f4c3ace8fcb07cb04be74ddc0b03a10b6fd9fc383cbcfb862dc84c958b0243) | 6301593 |

Borrower after the freeze is lifted: 2,100 TBILL and 0.9999988 tUSD in the wallet, positions `{"collateral":{},"liabilities":{},"supply":{}}`.


## Reset

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| oracle admin | restore NAV $1 (admin_set_nav) | [`719d7a9a13…`](https://stellar.expert/explorer/testnet/tx/719d7a9a13832f36565ce9b6283af49ee00a7da2a2b2e945b95ddf51a1c0588a) | 6316830 |
