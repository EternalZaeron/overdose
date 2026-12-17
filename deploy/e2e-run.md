# End-to-end run on testnet

Started 2026-12-17T18:18:35.576Z, finished 2026-12-17T18:20:20.952Z. Produced by `services/scripts/e2e.js` against the addresses in `deploy/testnet.json`. Amounts in tokens (7 decimals). Each scenario uses fresh accounts and starts from NAV $1.

## After: our liquidator (authorized by the TBILL issuer)

NAV written down to $0.9. The keeper opened the auction and liquidated on its own.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| borrower | new account GCVKQZ… (friendbot) | — |  |
| borrower | trustlines TBILL + TUSD | [`b5c461ccad…`](https://stellar.expert/explorer/testnet/tx/b5c461ccad1100404fad3d5ba855e8340e9f0a9c45b4d5455dc217ca67a6aa9c) | 6300768 |
| TBILL issuer | authorize the borrower | [`b0187ef7c8…`](https://stellar.expert/explorer/testnet/tx/b0187ef7c828058a161e32a5c19a9f55d27fb67396b31b601efa8a75aabd4eb3) | 6300769 |
| TBILL issuer | mint 10,000 TBILL to the borrower | [`d366869431…`](https://stellar.expert/explorer/testnet/tx/d366869431e3b3206871c67c38ce7f8ec9e421f0dfca878d89a759c9edb7c567) | 6300770 |
| borrower | supply 10,000 TBILL, borrow 8,400 tUSD | [`29d9ac9947…`](https://stellar.expert/explorer/testnet/tx/29d9ac99476aaa60dc212c930efb46700128955de93dc84b6fcd46316c46510f) | 6300771 |
| oracle admin | admin_set_nav 0.9 | [`07a59139da…`](https://stellar.expert/explorer/testnet/tx/07a59139dac57eded78954d38f5381ba0967f22ebbc71511e29bb3df9599d5d5) | 6300772 |
| keeper | new_auction 96% on the borrower | [`40f821af18…`](https://stellar.expert/explorer/testnet/tx/40f821af18ca775f40d3a32801eb04885590c352619f718c86aa07e44c530e3c) | 6300775 |
| keeper → liquidator | liquidate: fill + repay + withdraw + redeem at desk | [`baa7d3104f…`](https://stellar.expert/explorer/testnet/tx/baa7d3104f770cf4e021bb49469f90ed9899b1421d3874c23bacb1ac3c713889) | 6300966 |

Liquidation 189 ledgers into the auction: spent **8,400.0027194 tUSD**, seized **9,500 TBILL**, desk paid **8,507.25 tUSD**, profit **107.2472806 tUSD**.

| Balance after | TBILL | tUSD |
|---|---|---|
| Borrower GCVKQZ… (wallet) | 0 | 8,400 |
| Liquidator contract | 0 (before 0) | 200,107.2472806 (before 200,000) |
| Redemption desk | 9,500 (before 0) | 241,492.75 (before 250,000) |

Liquidator positions left in the pool: `{"collateral":{},"liabilities":{},"supply":{}}`

## Before: an outsider without the issuer's authorization

NAV written down to $0.9. The outsider filled 200 ledgers into the auction.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| borrower | new account GBC4UB… (friendbot) | — |  |
| borrower | trustlines TBILL + TUSD | [`4771846e69…`](https://stellar.expert/explorer/testnet/tx/4771846e69b37258e8326c3a57d54fc4e28a9baf57aed9dfe64d7f64b929398f) | 6301182 |
| TBILL issuer | authorize the borrower | [`600efc599a…`](https://stellar.expert/explorer/testnet/tx/600efc599aafaadd28e0083fe5d364dbbab9e2810ead277d1f68b6b42844e825) | 6301183 |
| TBILL issuer | mint 1,000 TBILL to the borrower | [`c9a4b9d88b…`](https://stellar.expert/explorer/testnet/tx/c9a4b9d88b9143a20de2277ecf9ba8de4b13c84ecfef3187448c608ab52b5601) | 6301184 |
| borrower | supply 1,000 TBILL, borrow 840 tUSD | [`d6a806416c…`](https://stellar.expert/explorer/testnet/tx/d6a806416c1d5ce7382927c3248dcec24bad861ddcf5e78c7a78e34b9e1b6040) | 6301185 |
| outsider | new account GBOF4Q… (friendbot) | — |  |
| outsider | trustlines TBILL + TUSD | [`91084567ef…`](https://stellar.expert/explorer/testnet/tx/91084567ef4238f2ba1db3b12f40f537bd2da3adcab2cd2611101420c0bee24a) | 6301187 |
| tUSD issuer | mint 2,000 tUSD to the outsider | [`fae02673a4…`](https://stellar.expert/explorer/testnet/tx/fae02673a4444c1209268caf11a80507417b727ce7b43e30d2cbdf0c37261e73) | 6301188 |
| oracle admin | admin_set_nav 0.9 | [`f39da9ed5a…`](https://stellar.expert/explorer/testnet/tx/f39da9ed5a180905ad4c4265d2e315bdd0172ac35a7874289bffd39219f56aca) | 6301189 |
| outsider | new_auction 100% on the borrower | [`d153bc6d1c…`](https://stellar.expert/explorer/testnet/tx/d153bc6d1ca9c27ddcc57c9280a310640dd3db750acf1097a23a3da1757e37ec) | 6301190 |
| outsider | fill + repay + withdraw TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — |  |
| outsider | fill + repay (Blend accepts) | [`b90bd18c0e…`](https://stellar.expert/explorer/testnet/tx/b90bd18c0ed8a453fe03df6422955e7a61c39c2b5dbdb864d097bf6195ce38fa) | 6301439 |
| outsider | withdraw the 1,000 TBILL it bought (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — |  |

| Balance after | TBILL in wallet | tUSD | TBILL left in the pool (b-tokens) |
|---|---|---|---|
| Outsider GBOF4Q… | 0 | 1,361.5997418 | 1,000 |

The outsider paid the debt and owns the collateral on paper, but cannot take it out of the pool. It can still borrow against it: it holds an economic position in TBILL the issuer never approved.

## Issuer freezes the pool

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
