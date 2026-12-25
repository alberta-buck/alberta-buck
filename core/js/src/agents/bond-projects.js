// Homes that cannot be insured until they are built. A project sells its bonds
// to citizens for saved dollars, buys BUCKs with them, and pays firms and their
// workers as the work is done. Property owners then buy the finished homes with
// mortgages from the local lender, which pays the savers back as they are repaid.
// Yields are left out: they move money between citizens. More projects start
// while the BUCK is cheap, so they buy it then and spend it later.
import { buyBuck } from "../market.js";
import { netPurchaseExpected, observeNetMarket } from "../net-market-quote.js";
import { TransactionReverted } from "../session.js";
import { excess, min } from "./amounts.js";
import { appetite } from "./savings-market.js";
import { WAGE_SHARE_PCT } from "./asset-books.js";

const RAW = 1_000_000n, PPM = 1_000_000n, YEAR = 365n, STEP_DAYS = 7;
const MIN_LAUNCH = 1_000n * RAW;
const DEPTH = 200n;                   // buy at most 0.5% of the pool a day, as property owners do
const PACE_MAX = 3_000_000n;          // never more than three times the usual pace

/** How fast to launch, in ppm of the usual pace. `premium` is the BUCK's price
 *  over the basket's, in ppm. `timingPct` more start for each 1% it is cheap. */
export function launchPace(premium, timingPct) {
  const pace = PPM - premium * BigInt(timingPct);
  return pace < 0n ? 0n : min(pace, PACE_MAX);
}

export class BondProjects {
  /** `pct` of yearly output is launched a year, and takes `weeks` to build. */
  constructor({ pct, timingPct, weeks }) {
    Object.assign(this, { pct, timingPct, weeks, under: [], owners: null, wagesPaid: 0n });
    this.book = { raised_usdc: 0n, bought_usdc: 0n, bought_buck: 0n, launched_buck: 0n, paid_buck: 0n, wages_buck: 0n, finished_buck: 0n };
  }

  async step(world, economy, elapsed, fair) {
    if (elapsed <= 0) return;
    const quote = await observeNetMarket(world.session, world.buck, world.usdc, world.netMarket.pool, world.netMarket.fee);
    if (elapsed % STEP_DAYS === 0) {
      this.wagesPaid = 0n;
      await this.launch(world, economy, fair, quote.price_num * fair.den * PPM / (quote.price_den * fair.num) - PPM);
      await this.work(world, economy, fair);
    }
    await this.buy(world, quote);
  }

  async launch(world, economy, fair, premium) {
    const yearly = economy.businesses.reduce((sum, firm) => sum + economy.openingYearlyWages(firm), 0n) * (economy.assetBooks?.output ?? PPM) / PPM;
    const keen = economy.market ? BigInt(Math.round(appetite(economy.market.rate) * 1e6)) : PPM;
    const wanted = yearly * BigInt(this.pct * STEP_DAYS) * launchPace(premium, this.timingPct) / (100n * YEAR * PPM) * keen / PPM;
    if (wanted < MIN_LAUNCH) return;
    if (economy.market) economy.market.wanted += wanted * fair.num / fair.den;
    const raised = await economy.usdcFlows.release(world, economy.citizen, this.wallet, wanted * fair.num / fair.den);
    const cost = raised * fair.den / fair.num;
    if (!cost) return;
    this.under.push({ cost, paid: 0n });
    this.book.raised_usdc += raised;
    this.book.launched_buck += cost;
  }

  async buy(world, quote) {
    const cash = await world.session.call(world.usdc, "balanceOf", [this.wallet.address]);
    const amount = min(cash, quote.reserve_usdc / DEPTH), expected = netPurchaseExpected(quote, amount);
    if (amount < RAW || !expected) return;
    try {
      const trade = await buyBuck(world, world.netMarket, this.wallet, amount, { minOut: expected * 99n / 100n });
      this.book.bought_usdc += trade.paid;
      this.book.bought_buck += trade.received;
    } catch (error) {
      if (!(error instanceof TransactionReverted)) throw error;
    }
  }

  /** Pay for a week's work. A project short of BUCKs waits for them. */
  async work(world, economy, fair) {
    let held = await economy.balance(world, this.wallet) * 9_999n / 10_000n, spend = 0n;
    for (const project of this.under) {
      const due = min(project.cost - project.paid, project.cost / BigInt(this.weeks) + 1n, held);
      project.paid += due;
      held -= due;
      spend += due;
    }
    if (spend) {
      this.wagesPaid = await economy.transfer(world, this.wallet, economy.citizen, spend * WAGE_SHARE_PCT / 100n, "project-wages");
      const materials = spend - spend * WAGE_SHARE_PCT / 100n, total = economy.businesses.reduce((sum, firm) => sum + firm.capitalBp, 0n);
      let paid = this.wagesPaid;
      for (const firm of economy.businesses) {
        const sent = await economy.transfer(world, this.wallet, firm.wallet, materials * firm.capitalBp / total, "project-materials");
        const books = economy.assetBooks?.rows?.get(firm);
        if (books) books.sold += sent;
        paid += sent;
      }
      this.book.wages_buck += this.wagesPaid;
      this.book.paid_buck += paid;
    }
    for (const done of this.under.filter((project) => project.paid >= project.cost)) {
      this.owners?.buyFinished(done.cost, fair);
      this.book.finished_buck += done.cost;
    }
    this.under = this.under.filter((project) => project.paid < project.cost);
  }

  async frame(world, economy) {
    const held = await economy.balance(world, this.wallet);
    return { ...Object.fromEntries(Object.entries(this.book).map(([key, value]) => [`projects_${key}`, String(value)])),
      projects_held_buck: String(held), projects_waiting_usdc: String(this.book.raised_usdc - this.book.bought_usdc),
      projects_unpaid_buck: String(this.under.reduce((sum, { cost, paid }) => sum + excess(cost, paid), 0n)) };
  }
}
