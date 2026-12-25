// Citizens put BUCKs they hold beyond their own targets into shares of the
// firms. A firm retires its own BUCKs with new capital first and keeps the
// rest as reserves. Shares pay a yearly yield in BUCKs, once wages are covered.
import { retirePrincipal } from "./retire-principal.js";

const RAW = 1_000_000n, YEAR = 365n;
const BUY_DAYS = 7, MIN_LOT = 1_000n * RAW;
const min = (a, b) => a < b ? a : b;
const excess = (a, b) => a > b ? a - b : 0n;

/** Split new capital by what each firm still lacks. With nothing lacking, by size. */
export function shareSplit(amount, firms) {
  const lacking = firms.reduce((sum, firm) => sum + firm.lacks, 0n);
  const weight = (firm) => lacking ? firm.lacks : firm.size;
  const total = firms.reduce((sum, firm) => sum + weight(firm), 0n);
  if (!total) return firms.map(() => 0n);
  const parts = firms.map((firm) => amount * weight(firm) / total);
  parts[parts.length - 1] += amount - parts.reduce((sum, part) => sum + part, 0n);
  return parts;
}

export class FirmShares {
  /** `pct` is the share of citizens' spare BUCKs invested each week.
   *  `yieldPct` is what shares pay a year on the capital put in. */
  constructor({ pct, yieldPct }) {
    Object.assign(this, { pct, yieldPct, capital: new Map() });
    this.book = { shares_bought_buck: 0n, shares_paid_buck: 0n, shares_missed_buck: 0n, shares_retired_buck: 0n };
  }

  async step(world, economy, elapsed) {
    if (elapsed % BUY_DAYS) return;
    // Firms with profit accounts pay their owners from profit instead.
    if (this.capital.size && !economy.profits) await this.pay(world, economy);
    if (this.pct) await this.buy(world, economy);
  }

  async pay(world, economy) {
    const settlements = economy.dailySettlements();
    for (const [i, firm] of economy.businesses.entries()) {
      const due = (this.capital.get(firm) ?? 0n) * BigInt(this.yieldPct) * BigInt(BUY_DAYS) / (100n * YEAR);
      const { wage, invoice } = settlements[i];
      const needed = firm.wageDue + firm.supplierArrears + (wage + invoice) * BigInt(BUY_DAYS);
      const spare = excess(await economy.balance(world, firm.wallet), needed);
      const paid = await economy.transfer(world, firm.wallet, economy.citizen, min(due, spare), "share-yield");
      this.book.shares_paid_buck += paid;
      this.book.shares_missed_buck += due - paid;
    }
  }

  async buy(world, economy) {
    const spare = [];
    for (const [wallet, target] of [[economy.citizen, economy.shortTarget], [economy.midTerm, economy.midTarget]]) {
      const keep = target + (economy.portfolioTargets.get(wallet.address) ?? 0n);
      spare.push([wallet, excess(await economy.balance(world, wallet), keep) * BigInt(this.pct) / 100n]);
    }
    if (spare.reduce((sum, [, amount]) => sum + amount, 0n) < MIN_LOT) return;
    const settlements = economy.dailySettlements();
    const firms = await Promise.all(economy.businesses.map(async (firm, i) => {
      const { wage, invoice } = settlements[i];
      const owed = economy.firmCredit.lines.get(firm.wallet.address)?.principal ?? 0n;
      return { size: firm.capitalBp, lacks: owed + excess(economy.businessTarget(firm, wage, invoice),
        await economy.balance(world, firm.wallet)) };
    }));
    const received = economy.businesses.map(() => 0n);
    for (const [wallet, amount] of spare) {
      for (const [i, part] of shareSplit(amount, firms).entries()) {
        received[i] += await economy.transfer(world, wallet, economy.businesses[i].wallet, part, "shares");
      }
    }
    for (const [i, firm] of economy.businesses.entries()) {
      this.capital.set(firm, (this.capital.get(firm) ?? 0n) + received[i]);
      this.book.shares_bought_buck += received[i];
      const line = economy.firmCredit.lines.get(firm.wallet.address);
      const amount = line ? min(line.principal, received[i] * 9_999n / 10_000n) : 0n;
      if (amount < MIN_LOT) continue;
      const done = await retirePrincipal(world, { address: firm.wallet.address }, line.id, amount);
      line.retired += done.retired;
      this.book.shares_retired_buck += done.retired;
      await economy.firmCredit.refresh(world, line);
    }
  }

  frame() {
    return { ...Object.fromEntries(Object.entries(this.book).map(([key, value]) => [key, String(value)])) };
  }
}
