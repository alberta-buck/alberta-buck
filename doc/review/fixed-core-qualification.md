# Fixed-quantity basket qualification

An idle core protected every surviving receipt’s subscribed BUCK times the definition vector on the frozen five-year futures tape and in the joint repricing and redemption stress. Funding timed extra inventory improved settlement proceeds over debt-matched passive inventory in both runs. The timed 5% arm gained only $817 over the core alone in stress, and 10% lost $569. Every arm beat holding demurraging BUCK and fell short of buying the same recipe directly with the same initial cash. The commodity benchmark remains the gate for a savings ROI claim. The stress result favors 5% of spare credit for any further timing trial.

## Subscriptions and exits

Use the published opening weights and prices to fix native quantities `q`. A subscriber transfers `D` existing BUCK. The book retains those BUCK and issues enough new principal to buy all `D × q` at the executable quote, including entry costs. At the trade mark the net equity contribution is `D` less execution cost. The subscriber receives that contribution divided by pre-flow NAV per share. The loan stays a liability. Gross issue can exceed `D` at a discount, and the deposit rejects if post-trade LOW credit or depth cannot pay for the complete vector. This assumes an atomic fill with prospective collateral eligible for credit.

The custody floor is `q × sum(surviving original receipt bases)`. The base uses each receipt’s BUCK actually delivered before execution costs, with no time decay. An exit debits the receipt’s own pro-rata original basis. Core units sold are capped at both the retiring share fraction and the slack above surviving bases. Core principal retires in the same proportion as core units sold. Overlay units and principal are separate and close pro rata. Execution and repayment happen before payout. Remaining surplus from an exit stays with the book. At the modeled floor, any payout shortfall after available cash is reported as a haircut on that request. A contract can bridge the gap with free cash or refuse to settle when the minimum-out or liquidity check fails. The modeled haircut retires the full requested shares and receipt basis, so its settlement amount and share ledger differ from a reverted or partially filled transaction. Loss in market value and illiquidity can prevent exits even with all required units.

The worked sequence uses `q = (0.01, 0.02, 0.03, 0.04, 0.05)` in LABR, CNST, FOOD, NRGC, PAXG order.

| Event | BUCK and shares | Native core units |
|---|---|---|
| First deposit at par | Retain 100 BUCK, issue 100.100 principal, mint 99.900 shares, cost 0.100 | Buy `(1, 2, 3, 4, 5)` |
| Second deposit with BUCK at a premium | Retain 50 BUCK, issue 42.042 principal, mint 59.485 shares at NAV 0.839840, cost 0.042 | Buy `(0.5, 1, 1.5, 2, 2.5)` |
| First receipt exits half its shares | Retire 49.950 shares and 50 of original basis. Take out 47.009 cash, sell for 39.487 BUCK, retire 44.546 principal, pay 0.039 cost, settle 41.911 BUCK | Sell `(0.470088, 0.940175, 1.410263, 1.880351, 2.350439)`. Surviving basis 100 BUCK requires `(1, 2, 3, 4, 5)` and actual custody exceeds each by 2.99% |
| If the second receipt exits half its shares first | Retire 29.743 shares and 25 of original basis. Take out 25 cash, sell for 21 BUCK, retire 23.690 principal, pay 0.021 cost, settle 22.289 BUCK. The full marked entitlement after execution costs is 24.958 BUCK, leaving a 2.669 BUCK gap | Sell `(0.25, 0.5, 0.75, 1, 1.25)`. Actual custody equals the 125 BUCK surviving basis floor |

Fair issuance at NAV and exact `D × q` purchases do not fix units per fungible share. The second deposit in the worked example reduces each opening units-per-share ratio to 94.02%. An opening-floor admission check would cap the new shares at 49.950 against 59.485 at fair NAV. The strict check rejects that deposit. Choosing a different share price, acquiring more units from a named source or using separate claims would change the product economics.

## Paired replay

The frozen published futures tape covers September 1, 2020 to September 1, 2025, with 1,827 closes. The two gross deposits are 1,000,000 BUCK at close 0 and 250,000 at close 1050. The first holder requests exit of 25% of their shares at close 1200. The second requests 60% at close 1201. The model sells remaining claims on the final close. Historical BUCK is at definition parity. The stress permanently reduces LABR/CNST/FOOD/NRGC prices by 40%/35%/10%/45% at close 1200, leaves PAXG unchanged, and applies a 0.88 definition-basket/BUCK price ratio and K of 0.10 for 42 days. It applies 12-day settlement lag, 2% execution costs and tighter exit and overlay depth for the first 18 days. Historical fees are 10 bp with K at 0.50. LOW collateral marks are 95% of modeled execution marks in both cases.

Timed trades use the previous close’s log-relative gap to a three-year exponential neutral and 30-day smoothed acceleration, with one year of warmup. The candidate builds toward 16 times the measured deficit when the gap is below −5% and acceleration is positive. It releases after the gap turns nonnegative and acceleration is negative. The 5% and 10% arms cap purchase principal at those fractions of spare headroom in the core-only ledger. Each purchase also faces a 2% per-TOKEN and 5% aggregate principal-at-risk cap versus current core equity, trade depth, and a 25 BUCK minimum. Existing positions can exceed recalculated limits after marks or rails change. The passive arm buys the opening definition mix at the end of warmup and again from the second subscription’s new headroom. It holds those quantities until required redemption or liquidation. Its allocation is calibrated retrospectively to match time-weighted filled principal within 0.02 BUCK. Mean marked exposure is reported as well because equal debt does not imply equal exposure by TOKEN or by day.

The holder comparison sums each cash payout in USD at its settlement mark. Its benchmarks follow the same original receipt basis and settlement dates. The BUCK comparator decays at 2% per year. The fixed recipe comparator marks native `D × q` at settlement. The direct comparator spends the same initial BUCK on the recipe at the subscription mark and liquidates at the same modeled spreads and costs. The portfolio pays a cash equivalent of the 25% treasury profit holdback on marked gains above the receipt’s decayed BUCK basis, scaled by the settled fraction. Share CAGR and drawdown use the pre-liquidation mark in BUCK. All return columns are cumulative except CAGR.

| Case | Arm | Share CAGR | Worst BUCK drawdown | Holder USD proceeds | Over demurraging BUCK | Over marked recipe | Over direct recipe |
|---|---|---:|---:|---:|---:|---:|---:|
| History | Core | 0.000% | 0.00% | 1,674,534 | +5.98% | −2.08% | −1.88% |
| History | Passive 5% | −0.035% | −0.17% | 1,672,663 | +5.86% | −2.19% | −1.99% |
| History | Timed 5% | +0.101% | −0.42% | 1,680,237 | +6.34% | −1.74% | −1.55% |
| History | Passive 10% | −0.053% | −0.26% | 1,671,708 | +5.80% | −2.24% | −2.04% |
| History | Timed 10% | +0.107% | −0.67% | 1,680,580 | +6.36% | −1.72% | −1.53% |
| Stress | Core | 0.000% | −12.01% | 1,187,653 | +2.16% | −1.78% | −1.58% |
| Stress | Passive 5% | −0.036% | −12.39% | 1,185,085 | +1.94% | −1.99% | −1.79% |
| Stress | Timed 5% | +0.026% | −12.37% | 1,188,471 | +2.23% | −1.71% | −1.51% |
| Stress | Passive 10% | −0.061% | −12.67% | 1,183,242 | +1.78% | −2.14% | −1.95% |
| Stress | Timed 10% | −0.018% | −12.37% | 1,187,084 | +2.12% | −1.82% | −1.63% |

| Case | Cap | Mean debt per arm | Mean exposure passive / timed | Timed issued and retired | Timed buy/sell fees | Timed carry | Timed fills |
|---|---:|---:|---:|---:|---:|---:|---:|
| History | 5% | 17,068 | 17,051 / 17,062 | 116,923 | 216 | 1,706 | 17 |
| History | 10% | 25,830 | 25,804 / 25,609 | 153,764 | 291 | 2,583 | 18 |
| Stress | 5% | 17,605 | 17,524 / 17,032 | 99,933 | 178 | 1,760 | 15 |
| Stress | 10% | 30,279 | 30,138 / 29,435 | 143,102 | 245 | 3,027 | 16 |

Amounts in the second table are BUCK. Each arm issued and retired 1,251,250 BUCK in core principal. The book repaid all overlay principal by the final sale. The stress exits settled at closes 1218 and 1219 in all arms, 18 days after their requests. Minimum core custody was 100% of each surviving basis target throughout all ten runs. The poorest minimum against the opening units per share was 99.970% in the stressed passive 10% arm. Binding floors reduced some individual payouts, with a maximum modeled haircut of 143 BUCK in stressed timed 10%. Portfolio credit stayed within the modeled LOW limit throughout the scenarios.

At 0/5/25 BUCK per overlay fill, the timed 5% historical advantage over passive was $7,581/$7,545/$7,398 and the stressed advantage was $3,390/$3,369/$3,288. The 10% comparison was $8,881/$8,839/$8,672 historically and $3,847/$3,822/$3,725 in stress. The earlier on-chain sleeve pair reported $3,469 and $4,454 incremental gas at its fixed conversion. Charging these amounts as additional USD overhead for scale would erase the stressed timed 5% advantage over the core. Those earlier runs used a different book and many more wheel calls. They do not establish the marginal gas of the fills modeled here. [On-chain gas measurements](buck-merge-readiness.org)

## Sensitivity to the EVM's 60-day warmup

Changing the warmup from 365 to 60 closes reversed the timed arms' advantage over the core. Removing the study-only 2% per-TOKEN and 5% total equity-relative limits then increased losses in both timed arms. The spare-credit percentage, overall LOW credit ceiling, depth, costs, carry and redemption schedule remained in force. Each passive allocation was recalibrated to within 0.02 BUCK of its timed arm's mean debt.

| Equity-relative caps | Spare credit | History vs core | History vs passive | Stress vs core | Stress vs passive |
|---|---:|---:|---:|---:|---:|
| Retained | 5% | −$1,664 | +$587 | −$5,062 | −$2,199 |
| Retained | 10% | −$1,242 | +$2,176 | −$6,368 | −$1,531 |
| Removed | 5% | −$1,975 | +$421 | −$5,692 | −$2,705 |
| Removed | 10% | −$3,940 | +$841 | −$11,378 | −$5,412 |

The table reports differences in aggregate USD holder proceeds. The first buy in every 60-close timed arm was PAXG at close 66. Its sale at close 880 lost about 4,115 BUCK at 5% of spare credit and 8,230 BUCK at 10% with the equity-relative caps removed, before financing carry. Native core custody held at or above the required floor in every arm, and stressed withdrawals still took 18 days. Both uncapped timed arms continued to trail the direct commodity recipe.

Repeating the 365-close run without those equity-relative caps isolates the warmup change. At 5% of spare credit the timed strategy gained $7,418 over core on history and $1,811 under stress. Its advantage over matched passive was $9,407 and $4,477 respectively. At 10% it gained $14,847 and $3,626 over core. Even the 365-close timed 5% arm trailed direct commodity ownership by 1.44% on history. Both warmups now have EVM treatments. Execution and valuation in this comparison follow the daily Python model. The sensitivity favors the core alone as the default. If timing remains available for research, 5% of spare credit is a ceiling for that trial. Its smaller stress loss gives no basis to claim a return advantage.

```sh
python -m alberta_buck.sim.basket_core_qualification \
  build/prices/px-futures-published-manifest-2025-09-01-1827d.json \
  build/sim/basket-core-warmup60-capped --warmup 60
python -m alberta_buck.sim.basket_core_qualification \
  build/prices/px-futures-published-manifest-2025-09-01-1827d.json \
  build/sim/basket-core-warmup60-uncapped --warmup 60 --no-principal-caps
python -m alberta_buck.sim.basket_core_qualification \
  build/prices/px-futures-published-manifest-2025-09-01-1827d.json \
  build/sim/basket-core-warmup365-uncapped --warmup 365 --no-principal-caps
```

## Limits and reproduction

The futures tape contains constituent close proxies. BUCK USD execution is inferred from the fixed recipe and scenario parity assumption. It is not a market BUCK/USDC bid. All fees, depth, and settlement lags are assumptions. Published futures closes do not identify intraday recovery or usable depth. The backtest reuses the period studied in earlier signal selection and the ex-post exposure match has no out-of-sample predictive meaning. The combined stress is one deterministic shock and gives no default probability or bounds on permanent loss. Greater market friction, stale marks, wrong-way BUCK repricing, or inability to settle gains can change the relative order. The model includes no LPs, parity trading, venue market impact from lending or issue, keeper payouts, lending claims, or realized Jubilee relief. Core acquisition credit has no carry charge in the base case, and overlay credit is charged 2% annually as a sensitivity assumption. An unsubsidized core paying 2% on principal near full subscribed cash would incur roughly 2% of basis annually before proceeds or relief, comparable to the BUCK comparator’s demurrage advantage. Payouts settle in modeled BUCK cash with a cash-equivalent treasury deduction. The actual treasury holds shares and may realize a different amount. The ledger uses floating-point native quantities and no token-decimal rounding.

```sh
python -m alberta_buck.sim.basket_core_qualification \
  build/prices/px-futures-published-manifest-2025-09-01-1827d.json \
  build/sim/basket-core-qualification
python -m pytest -q alberta_buck/test/test_basket_core_qualification.py
```

The runner verifies consecutive close indices and positive quotes from the existing frozen manifest. It records the exact CSV hashes in `summary.json`. Each arm’s JSON contains daily actual core and overlay quantities, corresponding floor coverage, remaining credit, cash, debt, exit queue length and carry alongside subscription, fill, retirement and holder cash-flow events.
