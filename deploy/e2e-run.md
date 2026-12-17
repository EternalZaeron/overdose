# End-to-end run on testnet

Started 2026-12-17T15:37:22.687Z, finished 2026-12-17T16:15:10.499Z. Produced by `services/scripts/e2e.js` against the addresses in `deploy/testnet.json`. Amounts in tokens (7 decimals).

## After: our liquidator (authorized by the TBILL issuer)

NAV written down to $0.85. The keeper opened the auction and liquidated on its own.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| e2e-lender | trustline tUSD | [`c70774ea13…`](https://stellar.expert/explorer/testnet/tx/c70774ea13c4bab0368aed9e50af4ab4d30ed8ca2403403a48b32538f9b80b76) | 6299645 |
| tUSD issuer | mint 50,000 tUSD to e2e-lender | [`0a221ed9db…`](https://stellar.expert/explorer/testnet/tx/0a221ed9db241ec7b04d0e5763d8777c2e6f34d145412a036a4b4bdff12b8781) | 6299646 |
| e2e-lender | supply 50,000 tUSD to the pool | [`ab59477d35…`](https://stellar.expert/explorer/testnet/tx/ab59477d358eec52ab3c9720e1ee88c0e94bd617ea3439407685114246a104c0) | 6299647 |
| e2e-alice | trustlines TBILL + tUSD | [`50d8dddb3a…`](https://stellar.expert/explorer/testnet/tx/50d8dddb3a6d5df54688aa8ecea2f11e615521523b3642892db4dff38d7878ec) | 6299648 |
| TBILL issuer | authorize e2e-alice | [`6aa7ab74d2…`](https://stellar.expert/explorer/testnet/tx/6aa7ab74d2724a06017f60e4a8a4bc22d9e6d9f7cd366d2b979423e96ec0be5f) | 6299649 |
| TBILL issuer | mint 10,000 TBILL to e2e-alice | [`014248f461…`](https://stellar.expert/explorer/testnet/tx/014248f461a3bf1484f4e7801622316975bccd249d4deff9f15a4bc103ec8e8d) | 6299650 |
| e2e-alice | supply 10,000 TBILL, borrow 8,000 tUSD | [`92e3006a79…`](https://stellar.expert/explorer/testnet/tx/92e3006a798c3e9d81d046042f32251bb185e1c82a0f41c80d8ba76807709777) | 6299651 |
| oracle admin | admin_set_nav 0.85 | [`94de0f8d5e…`](https://stellar.expert/explorer/testnet/tx/94de0f8d5e0057c9ac7f71d1bdcc70b28ebaa53d88cff614fdd446c6ca5e9d56) | 6299652 |
| keeper | new_auction 100% on e2e-alice | [`a587d1110a…`](https://stellar.expert/explorer/testnet/tx/a587d1110a75fe8f04ae403071b16b11813e889cfca14343934ac479901ca74f) | 6299654 |
| keeper → liquidator | liquidate: fill + repay + withdraw + redeem at desk | [`37db3b436a…`](https://stellar.expert/explorer/testnet/tx/37db3b436ad7391b43f54304164ad11c6fb35b109de932cd9d1979169e239083) | 6299848 |

Liquidation: spent **8,000.0049975 tUSD**, seized **9,650 TBILL**, desk paid **8,161.4875 tUSD**, profit **161.4825025 tUSD**.

| Balance after | TBILL | tUSD |
|---|---|---|
| Borrower GAH3KC… (wallet) | 0 | 8,000 |
| Liquidator contract | 0 (before 0) | 200,161.4825025 (before 200,000) |
| Redemption desk | 9,650 (before 0) | 191,838.5125 (before 200,000) |

Liquidator positions left in the pool: `{"collateral":{},"liabilities":{},"supply":{}}`

## Before: an outsider without the issuer's authorization

NAV written down to $0.75. The outsider filled at 200 ledgers into the auction.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| e2e-bob | trustlines TBILL + tUSD | [`238d068921…`](https://stellar.expert/explorer/testnet/tx/238d0689210e936424c72e30ccfbf95f659a9edc27f78a308a73eb369dd38b01) | 6299850 |
| TBILL issuer | authorize e2e-bob | [`ebc85058bb…`](https://stellar.expert/explorer/testnet/tx/ebc85058bbd7007441616fc0b49447d354bc04dafdaef013ecfce71056a01726) | 6299851 |
| TBILL issuer | mint 10,000 TBILL to e2e-bob | [`7518226a7a…`](https://stellar.expert/explorer/testnet/tx/7518226a7a972dc837ff6ff513ea046b7f1874f8edec2352c85afdc94298c29a) | 6299852 |
| e2e-bob | supply 10,000 TBILL, borrow 7,000 tUSD | [`4798f09060…`](https://stellar.expert/explorer/testnet/tx/4798f09060266b796529e16dd921fab1496e805d2627b1eaa616377f713e4d96) | 6299853 |
| e2e-outsider | trustlines TBILL (not authorized) + tUSD | [`9070104139…`](https://stellar.expert/explorer/testnet/tx/90701041390b7d2f138a499a143e61662c552bef5f3531ea60f1c1b0960bd826) | 6299854 |
| tUSD issuer | mint 20,000 tUSD to e2e-outsider | [`d83cca6a51…`](https://stellar.expert/explorer/testnet/tx/d83cca6a51a670b4b5c161042c36afe5d2d4b044cf30972bd3b4845a597c8878) | 6299855 |
| oracle admin | admin_set_nav 0.75 | [`bc329b449f…`](https://stellar.expert/explorer/testnet/tx/bc329b449f3e9fae058cfe37291663b756b670d8e720caa14ab9843b494123c4) | 6299856 |
| e2e-outsider | new_auction 100% on e2e-bob | [`dd29b85bc6…`](https://stellar.expert/explorer/testnet/tx/dd29b85bc62336b982201bf37831cfb90a36586ad9fc5de7252c3ea2beb34025) | 6299857 |
| e2e-outsider | fill + repay + withdraw TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — (simulation) |  |
| e2e-outsider | fill + repay (Blend accepts) | [`d32353d7db…`](https://stellar.expert/explorer/testnet/tx/d32353d7dbfab6cd6d53da8123713a8f06232150b9e418ba9f0dd135a91f6fbf) | 6300058 |
| e2e-outsider | withdraw the 10,000 TBILL it bought (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — (simulation) |  |

| Balance after | TBILL in wallet | tUSD | TBILL stuck in the pool (b-tokens) |
|---|---|---|---|
| Outsider GCJ53E… | 0 | 12,999.9957317 | 10,000 |

The outsider paid the debt, owns the collateral on paper, and cannot take it out of the pool.

## Issuer freezes the pool

The TBILL issuer revokes the pool's authorization, a borrower tries each action, the issuer restores it.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| e2e-carol | trustlines TBILL + tUSD | [`f3d1756952…`](https://stellar.expert/explorer/testnet/tx/f3d1756952039e60c4e40cac6c3e5abad11d3b20558ee5f3480cc25c0ad406d7) | 6300081 |
| TBILL issuer | authorize e2e-carol | [`1cce77416b…`](https://stellar.expert/explorer/testnet/tx/1cce77416b63e73355bb86f027bc74fcae21499797a2d3fa465bd5e67940f061) | 6300082 |
| TBILL issuer | mint 2,000 TBILL to e2e-carol | [`c1d4f7aef3…`](https://stellar.expert/explorer/testnet/tx/c1d4f7aef3a4e4ec04aa97e14a98d7326d33111ab782d7b1ce85da3af4fc9226) | 6300083 |
| e2e-carol | supply 2,000 TBILL, borrow 500 tUSD | [`e9aa366b23…`](https://stellar.expert/explorer/testnet/tx/e9aa366b237447d3cb868972f6bf649aff5b8d0f0065dc9b39de0f96fe2f2a8f) | 6300084 |
| TBILL issuer | mint 100 TBILL to e2e-carol | [`ef25dcb4c9…`](https://stellar.expert/explorer/testnet/tx/ef25dcb4c9c9b079fe28c13c492c9b7bfd94b644ea7da9ff2f0529d771818172) | 6300085 |
| TBILL issuer | freeze the pool: set_authorized(pool, false) | [`6d3660ab71…`](https://stellar.expert/explorer/testnet/tx/6d3660ab715bfa0f5cf7e1f2d6520b254df05f277af425bcc471e0a34503dc51) | 6300086 |
| e2e-carol | deposit 100 TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — (simulation) |  |
| e2e-carol | withdraw 100 TBILL (simulated)<br>→ refused: `Error(Contract, #11) BalanceDeauthorizedError: the TBILL issuer has not authorized this holder` | — (simulation) |  |
| e2e-carol | borrow 100 tUSD (simulated)<br>→ succeeds | — (simulation) |  |
| e2e-carol | repay 100 tUSD (simulated)<br>→ succeeds | — (simulation) |  |
| e2e-carol | repay 100 tUSD while frozen | [`2619fd2d74…`](https://stellar.expert/explorer/testnet/tx/2619fd2d74788eada85c34b7b401eddf9a3f5227fb9b7cf08e9e42c9609586e3) | 6300087 |
| TBILL issuer | lift the freeze: set_authorized(pool, true) | [`6bbe81e63a…`](https://stellar.expert/explorer/testnet/tx/6bbe81e63a34916c9e69f43322abb3d758cd9a095ec9a1fec79396bc6639d0e4) | 6300088 |
| tUSD issuer | mint 1.0000155 tUSD to e2e-carol for interest | [`1f9fe26c2f…`](https://stellar.expert/explorer/testnet/tx/1f9fe26c2f069b9efa17499509daeba2046c49be7fe9c2ff4ac8efec1dcdab00) | 6300089 |
| e2e-carol | repay all and withdraw all TBILL after the freeze | [`26bc0d0bdc…`](https://stellar.expert/explorer/testnet/tx/26bc0d0bdcf497e6fa74fd406cffaebac1171eb5e1b1b1372f1188d0c9c965cc) | 6300090 |

Borrower after the freeze is lifted: 4,200 TBILL and 0.9999972 tUSD in the wallet, positions `{"collateral":{},"liabilities":{},"supply":{}}`.

## Reset

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
| oracle admin | admin_set_nav 1 | [`dc0e151ddc…`](https://stellar.expert/explorer/testnet/tx/dc0e151ddc5e94c9147a35e334429233fe828cffe777f3c51181d6d443dc856a) | 6300091 |
