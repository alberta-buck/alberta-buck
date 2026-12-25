// What firms earn and what they do with it. Wages are a share of what people
// make, and firms keep the rest. A firm's profit is what it made in the week
// less wages, wear and insurance. Prices are taken to clear, so what is made
// is sold: owners are not left waiting for the sales their own spending makes.
// What tills really took is counted beside it, and cash limits what is paid.
// Bills and renewal come first, then the repayment due and the firm's own
// part of new assets. Owners get what is left and any idle cash, and spend it
// as they spend wages. With `trade`, firms sell abroad what is left unsold at
// home and bring in what people want beyond what is made, both in dollars.
// A large balance either way means money is stuck or loose in this economy.
import { excess, min } from "./amounts.js";
import { FirmTurnover } from "./firm-turnover.js";

const STEP_DAYS = 7n, YEAR = 365n;
const ABROAD = "0x000000000000000000000000000000000000dEaD";
const RESERVE_DAYS = 30n;             // dollar wages a firm keeps. It pays out what is beyond that over a quarter
const QUARTER = 13n;
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0n);

export class FirmProfits {
  /** `wagePct` is the share of what people make that is paid to them as wages.
   *  With `spreadPct`, firms differ in productivity and the losing ones close. */
  constructor({ wagePct, spreadPct = 0, switchPct = 0, trade = false }) {
    Object.assign(this, { spreadPct, switchPct, trade, exported: 0n, imported: 0n, closures: { closed_assets_buck: 0n, scrapped_assets_buck: 0n, closed_owed_buck: 0n, closed_shortfall_buck: 0n },
      wagePct, rows: null, dailyBuck: 0n });      // BUCKs citizens earn a day besides wages
  }

  /** Everything a firm has sold and owed since the world opened. */
  totals(world, economy, i) {
    const firm = economy.businesses[i], settled = economy.usdcFlows.frame().firms[i];
    const usdc = BigInt(settled?.spending_usdc ?? 0) + BigInt(settled?.improvements_usdc ?? 0)
      + (economy.sellers.receipts[i] ?? 0n) + (economy.otherSales.get(firm.wallet.address) ?? 0n)
      + world.householdLivingVendors.received(firm.wallet.address);
    const books = economy.assetBooks.rows.get(firm);
    return { usdc, buck: firm.spending + books.sold,
      wagesUsdc: BigInt(settled?.payroll_due_usdc ?? 0), wagesBuck: firm.payroll + firm.wageDue,
      worn: books.worn, premium: economy.firmCredit.lines.get(firm.wallet.address)?.premium ?? 0n };
  }

  open(world, economy) {
    this.rows = new Map(economy.businesses.map((firm, i) => {
      // Opening dividends: what firms make beyond wages and wear, before anyone has sold anything.
      const wages = economy.openingYearlyWages(firm);
      const wear = economy.assetBooks.yearlyWear(firm);
      const profit = excess(wages * BigInt(100 - this.wagePct) / 100n, wear), costs = 1 - Number(profit) / Number(wages);
      return [firm, { prior: this.totals(world, economy, i), weekly: profit * STEP_DAYS / YEAR, made: wages * STEP_DAYS / YEAR,
        turnover: this.spreadPct ? new FirmTurnover({ spreadPct: this.spreadPct, switchPct: this.switchPct, costs }) : null,
        unsold: 0n, output: 0n, sales: 0n, wages: 0n, worn: 0n, premium: 0n, profit: 0n, paid: 0n, paidBuck: 0n }];
    }));
    this.markDaily(economy);
  }

  markDaily(economy) {
    // What owners were paid last week, or expect in the first.
    const weekly = this.lastPaid ?? sum([...this.rows.values()], "weekly") * BigInt(economy.adoptionBp) / 10_000n;
    this.dailyBuck = (weekly + (economy.assetBooks.wagesPaid ?? 0n) + (economy.projects?.wagesPaid ?? 0n)) / STEP_DAYS;
  }

  /** What a firm may put into new assets this week from its own profit. */
  own(firm) { return this.rows ? excess(this.rows.get(firm).weekly, 0n) : 0n; }

  /** Renewal a firm can pay for, before counting wear against its profit. */
  renewal(firm, worn) {
    if (!this.rows) return worn;
    const row = this.rows.get(firm);
    // Losing firms let their assets run down.
    const kept = row.turnover ? worn * BigInt(Math.round((1 - row.turnover.losingShare(this.costs(row))) * 1e6)) / 1_000_000n : worn;
    return min(kept, excess(row.weekly + worn, 0n));
  }

  /** The average firm's costs over what it made last week. */
  costs(row) { return row.made > 0n ? 1 - Number(row.weekly) / Number(row.made) : 1; }

  /** Output from the same people and assets, against the opening. */
  productivity(economy) {
    if (!this.spreadPct || !this.rows) return 1;
    const size = economy.businesses.reduce((total, firm) => total + Number(firm.capitalBp), 0);
    return economy.businesses.reduce((total, firm) => total + this.rows.get(firm).turnover.productivity * Number(firm.capitalBp), 0) / size;
  }

  /** Losing firms close. Those that take over their assets owe their BUCKs now. */
  close(economy, firm, row, line) {
    row.turnover.switchPct = this.switchPct;
    const share = row.turnover.step(this.costs(row)), { assets, scrapped } = economy.assetBooks.close(firm, share);
    const owed = line ? line.principal * BigInt(Math.round(share * 1e6)) / 1_000_000n : 0n;
    if (line) line.due = min(line.principal, line.due + owed);
    this.closures.closed_assets_buck += assets;
    this.closures.scrapped_assets_buck += scrapped;
    this.closures.closed_owed_buck += owed;
    this.closures.closed_shortfall_buck += excess(owed, assets - scrapped);
  }

  /** Settle a week's part of what home sales left over, or fell short by. */
  async tradeAbroad(world, economy, firm, row, fair, floor) {
    const weekly = row.unsold / QUARTER, dollars = weekly * fair.num / fair.den;
    if (dollars > 0n) {
      await world.fiatIn(firm.wallet.key, dollars, { tag: "operating:exports" });
      this.exported += dollars;
      row.unsold -= weekly;
    } else if (dollars < 0n) {
      const paid = min(-dollars, excess(await economy.balance(world, firm.wallet, world.usdc), floor));
      if (!paid) return;
      await world.netSettlementOps.payExact(firm.wallet.address, ABROAD, paid);
      this.imported += paid;
      row.unsold += paid * fair.den / fair.num;
    }
  }

  /** Close the week, then pay owners. Returns the BUCKs paid. */
  async step(world, economy, elapsed, fair) {
    if (!this.rows) this.open(world, economy);
    this.markDaily(economy);
    if (!elapsed || BigInt(elapsed) % STEP_DAYS) return 0n;
    const settlements = economy.dailySettlements(), dollars = [];
    const toBuck = (usdc) => usdc * fair.den / fair.num;
    let paidBuck = 0n;
    for (const [i, firm] of economy.businesses.entries()) {
      const row = this.rows.get(firm), now = this.totals(world, economy, i);
      const change = (key) => now[key] - row.prior[key];
      const sales = change("buck") + toBuck(change("usdc")), wages = change("wagesBuck") + toBuck(change("wagesUsdc"));
      const worn = change("worn"), premium = change("premium");

      row.made = economy.openingYearlyWages(firm) * economy.assetBooks.output * STEP_DAYS / (1_000_000n * YEAR);
      const profit = row.made - row.made * BigInt(this.wagePct) / 100n - worn - premium;
      row.prior = now;
      row.output += row.made; row.sales += sales; row.wages += wages; row.worn += worn; row.premium += premium; row.profit += profit;
      row.weekly = profit;
      const wageDay = economy.dailyUsdcPayroll() * firm.capitalBp / economy.businesses.reduce((total, f) => total + f.capitalBp, 0n);
      if (this.trade) {
        row.unsold += row.made - sales;
        await this.tradeAbroad(world, economy, firm, row, fair, wageDay * STEP_DAYS);
      }

      const line = economy.firmCredit.lines.get(firm.wallet.address);
      if (row.turnover) this.close(economy, firm, row, line);
      const invested = economy.assetBooks.rows.get(firm).ownThisWeek;
      row.planned = excess(excess(row.weekly, line?.due ?? 0n), invested);
      const { wage, invoice } = settlements[i];
      const bills = firm.wageDue + firm.supplierArrears + (wage + invoice) * STEP_DAYS + (line?.due ?? 0n);
      const inBuck = row.planned * BigInt(economy.adoptionBp) / 10_000n;
      const held = await economy.balance(world, firm.wallet), reserve = economy.businessTarget(firm, wage, invoice) + (line?.due ?? 0n);
      const buck = await economy.transfer(world, firm.wallet, economy.citizen,
        min(inBuck + excess(held, reserve) / QUARTER, excess(held, bills)), "dividend");
      const cash = await economy.balance(world, firm.wallet, world.usdc);
      dollars.push(min((row.planned - inBuck) * fair.num / fair.den + excess(cash, wageDay * RESERVE_DAYS) / QUARTER, excess(cash, wageDay * STEP_DAYS)));
      paidBuck += buck;
      row.paidBuck += buck;
      row.paid += buck + toBuck(dollars[i]);
    }
    const paid = await economy.usdcFlows.distribute(world, economy.businesses.map((firm) => firm.wallet), economy.citizen, dollars);
    paid.forEach((amount, i) => { this.rows.get(economy.businesses[i]).paid -= toBuck(dollars[i]) - toBuck(amount); });
    this.lastPaid = paidBuck;
    this.markDaily(economy);
    return paidBuck;
  }

  frame() {
    const rows = [...this.rows.values()];
    return Object.fromEntries(Object.entries({ firm_output_buck: "output", firm_sales_buck: "sales", firm_wages_buck: "wages", firm_wear_buck: "worn",
      firm_insurance_buck: "premium", firm_profit_buck: "profit", firm_dividends_buck: "paid" })
      .map(([name, key]) => [name, String(sum(rows, key))])
      .concat([["firm_profit_yearly_buck", String(sum(rows, "weekly") * YEAR / STEP_DAYS)]])
      .concat(this.trade ? [["exports_usdc", String(this.exported)], ["imports_usdc", String(this.imported)]] : [])
      .concat(this.spreadPct ? [...Object.entries(this.closures).map(([key, value]) => [key, String(value)]),
        ["firms_losing_ppm", Math.round(1e6 * rows.reduce((total, row) => total + row.turnover.losingShare(this.costs(row)), 0) / rows.length)]] : []));
  }
}
