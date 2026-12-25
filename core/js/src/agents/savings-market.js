// The price of time. Citizens' saved dollars go to whoever will pay the yield:
// firms that sell shares to buy assets, projects that sell bonds, and owners
// who renovate. When they want more than people save, the yield rises, fewer
// things pay, and they want less. This one place replaces fixed shares of
// savings for each use. See growth_economy.py, which has the same responses.
import { excess } from "./amounts.js";

const RAW = 1_000_000n, YEAR = 365, STEP_DAYS = 7;
export const USUAL_YIELD = .03;       // after inflation and default insurance
const FLOOR = -.02, CEILING = .2;     // below the first, people would rather hold BUCKs, which lose 2% a year
const LAUNCH_RESPONSE = 20;           // e-fold fewer projects and renovations for each 5% it rises
const SPREAD_WEEKS = 26n;             // savings already waiting are offered over half a year

/** How much of what they would do at the usual yield people do at this one. */
export const appetite = (rate) => Math.min(3, Math.exp(-LAUNCH_RESPONSE * (rate - USUAL_YIELD)));

export class SavingsMarket {
  /** `homesPct` of pay goes to renovation at the usual yield. `speed` is how far
   *  the yield moves in a year, in %, when wants pass savings by 1% of output. */
  constructor({ homesPct, speed = 1 }) {
    Object.assign(this, { homesPct, speed, rate: USUAL_YIELD, wanted: 0n, seen: 0n });
    this.book = { shares_usdc: 0n, homes_usdc: 0n };
  }

  /** Dollars moved between wallets inside the economy. */
  get inside() { return this.book.shares_usdc + this.book.homes_usdc; }

  /** A firm sells shares for `amount`. Returns what savers had to give. */
  async raise(world, economy, firm, amount) {
    this.wanted += amount;
    const paid = await economy.usdcFlows.release(world, economy.citizen, firm.wallet, amount);
    this.book.shares_usdc += paid;
    return paid;
  }

  /** Renovation, then the yield. Call it each week after firms and projects have asked. */
  async close(world, economy) {
    const usdc = economy.usdcFlows.frame(), n = (key) => BigInt(usdc[key] ?? 0);
    const earned = n("payroll_usdc") + n("dividends_usdc"), saved = earned / 10n + n("sale_proceeds_usdc") - this.seen;
    this.seen += saved;
    const pay = saved * 10n;
    const homes = pay * BigInt(Math.round(this.homesPct * appetite(this.rate) * 1e4)) / 1_000_000n;
    this.wanted += homes;
    if (homes >= RAW) await this.renovate(world, economy, homes);
    const offered = saved + n("saved_usdc") / SPREAD_WEEKS;
    const output = economy.businesses.reduce((sum, firm) => sum + economy.openingYearlyWages(firm), 0n) * (economy.assetBooks?.output ?? RAW) / RAW;
    const gap = Number(this.wanted - offered) / (Number(output) * STEP_DAYS / YEAR);
    this.rate = Math.min(CEILING, Math.max(FLOOR, this.rate + this.speed * gap * STEP_DAYS / YEAR));
    this.lastWanted = this.wanted;
    this.lastOffered = offered;
    this.wanted = 0n;
  }

  async renovate(world, economy, amount) {
    const total = economy.businesses.reduce((sum, firm) => sum + firm.capitalBp, 0n);
    for (const firm of economy.businesses) {
      const paid = await economy.usdcFlows.release(world, economy.citizen, firm.wallet, amount * firm.capitalBp / total);
      economy.recordSale(firm.wallet.address, paid);
      this.book.homes_usdc += paid;
    }
  }

  frame() {
    return { yield_ppm: Math.round(this.rate * 1e6), market_shares_usdc: String(this.book.shares_usdc), market_homes_usdc: String(this.book.homes_usdc),
      market_wanted_usdc: String(this.lastWanted ?? 0n), market_offered_usdc: String(excess(this.lastOffered ?? 0n, 0n)) };
  }
}
