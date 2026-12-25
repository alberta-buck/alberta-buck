// What firms earn and what they do with it. Wages are a share of what people
// make, and firms keep the rest. Each week a firm counts its sales, wages,
// wear and insurance. Bills and renewal come first, then the repayment due
// and its own part of new assets. Owners get what is left, and spend it as
// they spend wages.
import { excess, min } from "./amounts.js";

const STEP_DAYS = 7n, YEAR = 365n;
const AVERAGE_WEEKS = 13n;            // dividends follow a quarter's profit, not one week's
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0n);

export class FirmProfits {
  /** `wagePct` is the share of what people make that is paid to them as wages. */
  constructor({ wagePct }) {
    Object.assign(this, { wagePct, rows: null, dailyBuck: 0n });      // BUCKs citizens earn a day besides wages
  }

  /** Everything a firm has sold and owed since the world opened. */
  totals(world, economy, i) {
    const firm = economy.businesses[i], settled = economy.usdcFlows.frame().firms[i];
    const usdc = BigInt(settled?.spending_usdc ?? 0) + BigInt(settled?.improvements_usdc ?? 0)
      + (economy.sellers.receipts[i] ?? 0n) + (economy.otherSales.get(firm.wallet.address) ?? 0n)
      + world.householdLivingVendors.received(firm.wallet.address);
    const books = economy.assetBooks.rows.get(firm);
    return { usdc, buck: firm.spending + books.sold, supplies: firm.supplierAccrual - firm.supplierReceived,
      wagesUsdc: BigInt(settled?.payroll_due_usdc ?? 0), wagesBuck: firm.payroll + firm.wageDue,
      worn: books.worn, premium: economy.firmCredit.lines.get(firm.wallet.address)?.premium ?? 0n };
  }

  open(world, economy) {
    this.rows = new Map(economy.businesses.map((firm, i) => {
      // Opening dividends: what firms make beyond wages and wear, before anyone has sold anything.
      const wages = economy.openingYearlyWages(firm);
      const wear = economy.assetBooks.yearlyWear(firm);
      return [firm, { prior: this.totals(world, economy, i), weekly: excess(wages * BigInt(100 - this.wagePct) / 100n, wear) * STEP_DAYS / YEAR,
        sales: 0n, wages: 0n, worn: 0n, premium: 0n, profit: 0n, paid: 0n, paidBuck: 0n }];
    }));
    this.markDaily(economy);
  }

  markDaily(economy) {
    const weekly = [...this.rows.values()].reduce((total, row) => total + (row.planned ?? row.weekly), 0n);
    this.dailyBuck = (weekly * BigInt(economy.adoptionBp) / 10_000n + (economy.assetBooks.wagesPaid ?? 0n)) / STEP_DAYS;
  }

  /** What a firm may put into new assets this week from its own profit. */
  own(firm) { return this.rows ? excess(this.rows.get(firm).weekly, 0n) : 0n; }

  /** Renewal a firm can pay for, before counting wear against its profit. */
  renewal(firm, worn) { return this.rows ? excess(this.rows.get(firm).weekly + worn, 0n) : worn; }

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
      const profit = sales - wages - change("supplies") - worn - premium;
      row.prior = now;
      row.sales += sales; row.wages += wages; row.worn += worn; row.premium += premium; row.profit += profit;
      row.weekly += (profit - row.weekly) / AVERAGE_WEEKS;

      const line = economy.firmCredit.lines.get(firm.wallet.address);
      const invested = economy.assetBooks.rows.get(firm).ownThisWeek;
      row.planned = excess(excess(row.weekly, line?.due ?? 0n), invested);
      const { wage, invoice } = settlements[i];
      const bills = firm.wageDue + firm.supplierArrears + (wage + invoice) * STEP_DAYS + (line?.due ?? 0n);
      const inBuck = row.planned * BigInt(economy.adoptionBp) / 10_000n;
      const buck = await economy.transfer(world, firm.wallet, economy.citizen,
        min(inBuck, excess(await economy.balance(world, firm.wallet), bills)), "dividend");
      const cash = await economy.balance(world, firm.wallet, world.usdc);
      dollars.push(min((row.planned - inBuck) * fair.num / fair.den, excess(cash, economy.protectedCash(firm.wallet, cash))));
      paidBuck += buck;
      row.paidBuck += buck;
      row.paid += buck + toBuck(dollars[i]);
    }
    const paid = await economy.usdcFlows.distribute(world, economy.businesses.map((firm) => firm.wallet), economy.citizen, dollars);
    paid.forEach((amount, i) => { this.rows.get(economy.businesses[i]).paid -= toBuck(dollars[i]) - toBuck(amount); });
    this.markDaily(economy);
    return paidBuck;
  }

  frame() {
    const rows = [...this.rows.values()];
    return Object.fromEntries(Object.entries({ firm_sales_buck: "sales", firm_wages_buck: "wages", firm_wear_buck: "worn",
      firm_insurance_buck: "premium", firm_profit_buck: "profit", firm_dividends_buck: "paid" })
      .map(([name, key]) => [name, String(sum(rows, key))])
      .concat([["firm_profit_yearly_buck", String(sum(rows, "weekly") * YEAR / STEP_DAYS)]]));
  }
}
