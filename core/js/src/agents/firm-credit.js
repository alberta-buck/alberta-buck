// Firms issue BUCK against their own insured assets: buildings, vehicles,
// equipment and stock. A firm draws only what its coming BUCK bills need
// beyond the BUCKs it holds, and repays before it builds BUCK savings. It can
// also repay a share of what it owes each year, from sales. BUCKs issued to
// buy assets can be repaid as those assets wear, and no sooner.
import { PREMIUM_RATE_BP, executeDraw, issueRoom, planDraw } from "./issue-principal.js";
import { retirePrincipal } from "./retire-principal.js";

const RAW = 1_000_000n, BP = 10_000n;
const MIN_LOT = 1_000n * RAW;
const FACE_YEARS = 20n;               // unactivated face pledged once, in years of the firm's full wages
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const excess = (a, b) => a > b ? a - b : 0n;

export class FirmCredit {
  /** `assetsPct` is each firm's pledged assets as a share of its yearly BUCK
   *  wages, so they grow with the business. `days` is how far ahead credit
   *  may cover BUCK bills. `repayPct` is the share repaid a year.
   *  `wearPct` repays what bought assets at this percentage of their wear. */
  constructor({ assetsPct, days, repayPct = 0, wearPct = 0, wearRate = 0 }) {
    Object.assign(this, { assetsPct, days, repayPct, wearPct, wearBp: BigInt(Math.round(wearRate * 10_000)), lines: new Map() });
  }

  async open(world, firm, yearlyWages) {
    const face = yearlyWages * FACE_YEARS;
    await world.pledgeInsured(firm.wallet.key, [face], PREMIUM_RATE_BP, { tag: "firm:assets" });
    const [id] = world._credits.get(firm.wallet.key.address);
    const line = { id, face, status: "ready", issued: 0n, premium: 0n, retired: 0n, due: 0n, term: 0n, refusals: 0 };
    this.lines.set(firm.wallet.address, line);
    return this.refresh(world, line);
  }

  async refresh(world, line) {
    const f = await world.netCreditOps.facility(line.id);
    line.term = min(line.term, f.issued);
    return Object.assign(line, { principal: f.issued, activated: f.activated, spendable: f.spendable });
  }

  /** @param bills   BUCK already owed
   *  @param daily   BUCK wages and supplier bills a day
   *  @param target  the firm's ordinary BUCK reserve
   *  @param wages   yearly BUCK wages
   *  @param fullWages yearly wages in both currencies
   *  @param insured what the firm's asset book insures, when it keeps one */
  async step(world, firm, { bills, daily, target, wages, fullWages, insured }) {
    let line = this.lines.get(firm.wallet.address);
    if (!line) {
      if (!(insured ?? BigInt(this.assetsPct)) || !fullWages) return;
      line = await this.open(world, firm, fullWages);
    }
    await this.refresh(world, line);
    line.enrolled = min(line.face, insured ?? wages * BigInt(this.assetsPct) / 100n);
    const owner = { address: firm.wallet.address };
    // Scheduled repayments come from BUCKs beyond the bills credit would cover.
    const term = this.wearPct ? line.term : 0n;      // repaid only as the assets it bought wear
    line.due = min(line.principal, line.due + (line.principal - term) * BigInt(this.repayPct) / 36_500n
      + term * this.wearBp * BigInt(this.wearPct) / (100n * BP * 365n));
    const scheduled = line.due < MIN_LOT ? 0n
      : min(line.due, excess(line.spendable, bills + daily * BigInt(this.days) + 1n));
    const spare = excess(line.spendable, target + 1n);
    const early = min(spare, line.principal - term);
    const amount = min(line.principal, early > scheduled ? early : scheduled);
    if (line.principal && amount >= min(MIN_LOT, line.principal)) {
      const done = await retirePrincipal(world, owner, line.id, amount);
      line.retired += done.retired;
      if (amount === scheduled) line.term = excess(line.term, done.retired);
      line.due = excess(line.due, done.retired);
      line.status = done.retired ? "repaid" : done.status;
      await this.refresh(world, line);
      return;
    }
    // Never draw past the reserve. Whatever is above it is repaid the next day.
    const reach = min(bills + daily * BigInt(this.days), bills > target ? bills : target);
    const short = excess(reach, line.spendable);
    line.status = "ready";
    if (!this.days || short < MIN_LOT) return;
    const k = await world.session.call(world.kctrl, "currentBuckK");
    const wanted = min(short, issueRoom({ enrolled: line.enrolled, k, principal: line.principal }));
    const plan = wanted < MIN_LOT ? null : await planDraw(world.netCreditOps, line, wanted, k);
    if (!plan || plan.amount < MIN_LOT) { line.status = "no-room"; return; }
    if (plan.quote.reserveShortfall) { line.status = "funding-gate"; return; }
    if (await executeDraw(world, owner, line.id, plan)) {
      line.issued += plan.amount;
      line.premium += plan.quote.premium;
      line.status = "drawn";
    } else {
      line.refusals += 1;
      line.status = "issue-refused";
    }
    await this.refresh(world, line);
  }

  /** Draw to buy an asset that joins the insured book. Returns what was drawn. */
  async draw(world, firm, insured, wanted) {
    const line = this.lines.get(firm.wallet.address);
    if (!line) return 0n;
    await this.refresh(world, line);
    line.enrolled = min(line.face, insured);
    const k = await world.session.call(world.kctrl, "currentBuckK");
    const amount = min(wanted, issueRoom({ enrolled: line.enrolled, k, principal: line.principal }));
    const plan = amount < MIN_LOT ? null : await planDraw(world.netCreditOps, line, amount, k);
    if (!plan || plan.amount < MIN_LOT || plan.quote.reserveShortfall
        || !await executeDraw(world, { address: firm.wallet.address }, line.id, plan)) return 0n;
    line.issued += plan.amount;
    line.premium += plan.quote.premium;
    line.term += plan.amount + plan.quote.premium;
    line.status = "invested";
    await this.refresh(world, line);
    return plan.amount;
  }

  frame() {
    const lines = [...this.lines.values()];
    const sum = (key) => String(lines.reduce((total, line) => total + (line[key] ?? 0n), 0n));
    for (const line of lines) {
      if (line.principal !== line.issued + line.premium - line.retired) throw new Error("A firm's BUCK debt does not reconcile");
    }
    return { firm_pledged_buck: sum("enrolled"), firm_debt_buck: sum("principal"), firm_issued_buck: sum("issued"),
      firm_premium_buck: sum("premium"), firm_repaid_buck: sum("retired"),
      ...(this.wearPct ? { firm_term_buck: sum("term"), firm_due_buck: sum("due") } : {}), firm_credit_status: lines.map((line) => line.status) };
  }
}
