// Citizens deepen the BUCK/USDC pool as BUCK payments grow. They supply BUCK
// they hold beyond their own targets and an equal value of saved USDC. The
// pool then trades more a day at the same price impact.
import { buyBuck, openTrading } from "../market.js";
import { netPurchaseExpected, observeNetMarket } from "../net-market-quote.js";
import { TransactionReverted } from "../session.js";
import { fullRangeTicks } from "../v3.js";

const RAW = 1_000_000n, BP = 10_000n;
const PACE_DAYS = 30n, MAX_STEP_BP = 100n;     // close a gap over a month, at most 1% of the pool a day
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const excess = (a, b) => a > b ? a - b : 0n;

/** USDC side to add today. The pool's target is N days of BUCK wages a side. */
export function liquidityStep({ dailyWages, days, reserve }) {
  return min(excess(dailyWages * BigInt(days), reserve) / PACE_DAYS, reserve * MAX_STEP_BP / BP);
}

/** Open full-range liquidity with everything the wallet holds. `total` is the
 *  pool's liquidity when `q` was quoted. */
export async function mintHeld(world, lp, q, total) {
  const { session, buck, usdc, poolUB } = world;
  const [lo, hi] = fullRangeTicks(10);
  const [t0, t1, heldBuck, heldUsdc] = await Promise.all([session.call(poolUB, "token0"), session.call(poolUB, "token1"),
    session.call(buck, "balanceOf", [lp.address]), session.call(usdc, "balanceOf", [lp.address])]);
  // A new position is charged nominal BUCK, so size it from cash in hand.
  const minted = min(heldBuck * total / q.reserve_buck, heldUsdc * total / q.reserve_usdc) * 9_990n / BP;
  if (minted) await session.send(lp, "mint", [poolUB.address, lo, hi, minted, t0, t1],
    { tag: "liquidity:community-mint", gas: 3_000_000n });
  return minted;
}

export class CommunityLiquidity {
  constructor(days) {
    this.days = days;
    this.book = { citizens_buck: 0n, savings_usdc: 0n, bought_buck: 0n, spent_usdc: 0n, minted_liquidity: 0n };
  }

  async setup(world, operating) {
    if (!operating?.usdcFlows) throw new Error("Community liquidity needs citizens with funded USDC wages");
    this.operating = operating;
    this.lp = await world.proxyFor({ address: "operating:liquidity" });
  }

  async step(world) {
    if (!this.days || !this.operating.incomePolicy) return;
    const { session, buck, usdc, netMarket } = world, op = this.operating;
    const quote = () => observeNetMarket(session, buck, usdc, netMarket.pool, netMarket.fee);
    let q = await quote();
    const add = liquidityStep({ dailyWages: op.annualPayroll / 365n, days: this.days, reserve: q.reserve_usdc });
    if (add < 100n * RAW) return;
    if (!this.trading) await openTrading(world, netMarket, { address: this.lp.address });
    this.trading = true;
    const wanted = add * q.price_den / q.price_num, value = (amount) => amount * q.price_num / q.price_den;
    const surplus = [];
    for (const [wallet, target] of [[op.citizen, op.shortTarget], [op.midTerm, op.midTarget]]) {
      const keep = target + (op.portfolioTargets.get(wallet.address) ?? 0n);
      surplus.push([wallet, excess(await op.balance(world, wallet), keep)]);
    }
    const supplied = min(wanted, surplus.reduce((sum, [, amount]) => sum + amount, 0n));
    const buying = min(value(wanted - supplied), q.reserve_usdc / 400n);
    const cost = value(supplied) + 2n * buying;
    const got = await op.usdcFlows.release(world, op.citizen, this.lp, cost);
    if (got < 100n * RAW) return;
    this.book.savings_usdc += got;
    let left = supplied * got / cost;
    for (const [wallet, amount] of surplus) {
      const moved = await op.transfer(world, wallet, this.lp, min(left, amount), "liquidity");
      left -= moved;
      this.book.citizens_buck += moved;
    }
    const spend = buying * got / cost;
    if (spend >= 100n * RAW) {
      try {
        const trade = await buyBuck(world, netMarket, { address: this.lp.address }, spend,
          { minOut: netPurchaseExpected(q, spend) * 99n / 100n });
        this.book.bought_buck += trade.received;
        this.book.spent_usdc += trade.paid;
        q = await quote();
      } catch (error) {
        if (!(error instanceof TransactionReverted)) throw error;
      }
    }
    this.book.minted_liquidity += await mintHeld(world, this.lp, q,
      await session.call(world.poolUB, "liquidity"));
  }

  frame() { return Object.fromEntries(Object.entries(this.book).map(([key, value]) => [key, String(value)])); }
}
