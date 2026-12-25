import { TransactionReverted } from "../session.js";

const spendingShare = (amount) => amount * 9n / 10n;
const total = (rows, field) => rows.reduce((sum, row) => sum + row[field], 0n);
const count = (rows, field) => rows.reduce((sum, row) => sum + row[field], 0);

function allocate(amount, shares) {
  const weight = shares.reduce((sum, share) => sum + share, 0n);
  let remaining = amount;
  return shares.map((share, i) => {
    const portion = i === shares.length - 1 ? remaining : amount * share / weight;
    remaining -= portion;
    return portion;
  });
}

/** Complementary payroll, consumer purchases and home improvements funded by existing USDC. */
export class OperatingUsdcFlows {
  #improvementPct;
  #improvements = 0n;
  #released = 0n;
  #proceeds = 0n;
  #firms = [];
  #terms;
  #day;
  #active = false;
  #pending;

  constructor(improvementPct = 0) {
    if (!Number.isInteger(improvementPct) || improvementPct < 0 || improvementPct > 100) {
      throw new Error("USDC home improvement percentage must be a whole number from 0 to 100");
    }
    this.#improvementPct = BigInt(improvementPct);
  }

  /** Wages and sale proceeds kept so far, before improvements and releases. */
  #retained() {
    const payroll = this.#earned();
    return payroll - spendingShare(payroll) + this.#proceeds;
  }

  /** Wages and dividends paid to citizens. */
  #earned() { return total(this.#firms, "payroll") + total(this.#firms, "dividends"); }

  get reservedCash() { return this.#earned() + this.#proceeds - total(this.#firms, "spending") - this.#improvements - this.#released; }

  /** Count USDC citizens receive for surplus BUCK wages as savings. */
  creditProceeds(amount) {
    if (typeof amount !== "bigint" || amount < 0n) throw new Error("Sale proceeds must be a nonnegative amount");
    this.#proceeds += amount;
  }

  /** Pay retained wages to another wallet, at most what citizens still hold as savings. */
  async release(world, citizen, to, requested) {
    if (this.#active) throw new Error("USDC settlement is already active");
    if (!this.#firms.length || requested <= 0n) return 0n;
    // Overdue consumer bills keep their claim on the wallet.
    const unpaid = total(this.#firms, "spendingDue") - total(this.#firms, "spending");
    const available = this.reservedCash - unpaid;
    const amount = requested < available ? requested : available;
    if (amount <= 0n) return 0n;
    const paid = await this.#pay(world, citizen, to, amount);
    this.#released += paid;
    return paid;
  }

  /** Pay firms' owners, before the day's wages. They spend it as wages. Returns what each firm paid. */
  async distribute(world, firms, citizen, amounts, places = firms.map((_, i) => i)) {
    if (this.#active || !this.#firms.length || this.#day?.phase !== "complete") throw new Error("Dividends need a settled day");
    const paid = [];
    for (const [i, amount] of amounts.entries()) {
      paid.push(amount > 0n ? await this.#pay(world, firms[i], citizen, amount) : 0n);
      this.#firms[places[i]].dividends += paid[i];
    }
    return paid;
  }

  async act(world, firms, citizen, shares, payrollDue, elapsed) {
    if (this.#active) throw new Error("USDC settlement is already active");
    if (!Number.isSafeInteger(elapsed) || elapsed < 0 || typeof payrollDue !== "bigint" || payrollDue < 0n
        || !firms.length || firms.length !== shares.length || shares.some((share) => typeof share !== "bigint" || share <= 0n)) {
      throw new Error("Invalid USDC settlement terms");
    }
    const addresses = [...firms, citizen].map((wallet) => wallet.address.toLowerCase());
    if (new Set(addresses).size !== addresses.length) throw new Error("USDC settlement requires distinct wallets");
    const terms = [...addresses, ...shares].join(":");
    if (this.#terms !== undefined && this.#terms !== terms) throw new Error("USDC settlement wallets or shares changed");
    if (!this.#terms) {
      this.#terms = terms;
      this.#firms = firms.map(() => ({
        due: 0n, payroll: 0n, dividends: 0n, spendingDue: 0n, spending: 0n, payrollMisses: 0, spendingMisses: 0, improvements: 0n,
      }));
    }
    if (this.#day && (elapsed < this.#day.elapsed || (elapsed === this.#day.elapsed && payrollDue !== this.#day.payrollDue)
        || (elapsed > this.#day.elapsed && this.#day.phase !== "complete"))) {
      throw new Error("USDC settlement day changed before completion or moved backwards");
    }
    if (this.#day?.elapsed !== elapsed) {
      let improvementBudget = 0n;
      if (this.#improvementPct && elapsed > 0 && elapsed % 30 === 0) {
        // Earmark only earnings retained before today's payroll.
        improvementBudget = (this.#retained() - this.#released) * this.#improvementPct / 100n - this.#improvements;
      }
      this.#day = { elapsed, payrollDue, improvementBudget, phase: "payroll", nextFirm: 0 };
      allocate(payrollDue, shares).forEach((amount, i) => { this.#firms[i].due += amount; });
    }
    this.#active = true;
    try {
      const day = this.#day;
      if (day.phase === "payroll") {
        for (; day.nextFirm < firms.length; day.nextFirm++) {
          const i = day.nextFirm, firm = this.#firms[i], due = firm.due - firm.payroll;
          const paid = await this.#pay(world, firms[i], citizen, due);
          firm.payroll += paid;
          if (paid < due) firm.payrollMisses++;
        }
        const earned = spendingShare(this.#earned()) - total(this.#firms, "spendingDue");
        allocate(earned, shares).forEach((amount, i) => { this.#firms[i].spendingDue += amount; });
        day.phase = "spending";
        day.nextFirm = 0;
      }
      if (day.phase === "spending") {
        const saved = this.#retained() - this.#improvements - this.#released;
        for (; day.nextFirm < firms.length; day.nextFirm++) {
          const i = day.nextFirm, firm = this.#firms[i], due = firm.spendingDue - firm.spending;
          const paid = await this.#pay(world, citizen, firms[i], due, saved);
          firm.spending += paid;
          if (paid < due) firm.spendingMisses++;
        }
        if (day.improvementBudget > 0n) {
          // Set aside unpaid regular bills and all savings outside this month's budget.
          day.improvementReserve = this.reservedCash - day.improvementBudget;
          day.improvementsDue = allocate(day.improvementBudget, shares);
          day.phase = "improvements";
          day.nextFirm = 0;
        } else {
          day.phase = "complete";
        }
      }
      if (day.phase === "improvements") {
        for (; day.nextFirm < firms.length; day.nextFirm++) {
          const i = day.nextFirm;
          const paid = await this.#pay(world, citizen, firms[i], day.improvementsDue[i], day.improvementReserve);
          this.#firms[i].improvements += paid;
          this.#improvements += paid;
        }
        day.phase = "complete";
      }
    } finally {
      this.#active = false;
    }
  }

  async #pay(world, from, to, due, reserved = 0n) {
    const ops = world.netSettlementOps;
    if (this.#pending) {
      const { hash, amount } = this.#pending;
      if (!hash) throw new Error("USDC settlement outcome is unknown and its hash is unavailable");
      const receipt = await world.session.client.getTransactionReceipt({ hash });
      if (receipt?.transactionHash?.toLowerCase() !== hash.toLowerCase()) throw new Error("USDC settlement receipt hash mismatch");
      if (receipt.status !== "reverted") ops.paymentFromReceipt(from.address, to.address, amount, receipt, hash);
      this.#pending = undefined;
      return receipt.status === "reverted" ? 0n : amount;
    }
    if (due === 0n) return 0n;
    const balance = await world.session.call(world.usdc, "balanceOf", [from.address]);
    const available = balance - reserved;
    const amount = due < available ? due : available;
    if (amount <= 0n) return 0n;
    this.#pending = { amount, hash: null };
    try {
      await ops.payExact(from.address, to.address, amount);
    } catch (error) {
      if (error instanceof TransactionReverted && error.receipt?.status === "reverted" && error.transactionHash) {
        this.#pending = undefined;
        return 0n;
      }
      this.#pending.hash = error?.transactionHash ?? null;
      throw error;
    }
    this.#pending = undefined;
    return amount;
  }

  frame() {
    const payrollDue = total(this.#firms, "due"), payroll = total(this.#firms, "payroll");
    const dividends = total(this.#firms, "dividends");
    const planned = spendingShare(payrollDue + dividends), spending = total(this.#firms, "spending");
    return {
      payroll_due_usdc: String(payrollDue), payroll_usdc: String(payroll), payroll_arrears_usdc: String(payrollDue - payroll),
      payroll_misses: count(this.#firms, "payrollMisses"), planned_spending_usdc: String(planned), spending_usdc: String(spending),
      spending_arrears_usdc: String(total(this.#firms, "spendingDue") - spending), spending_gap_usdc: String(planned - spending),
      spending_misses: count(this.#firms, "spendingMisses"), saved_usdc: String(this.#retained() - this.#improvements - this.#released),
      ...(dividends ? { dividends_usdc: String(dividends) } : {}),
      ...(this.#proceeds ? { sale_proceeds_usdc: String(this.#proceeds) } : {}),
      ...(this.#released ? { released_usdc: String(this.#released) } : {}),
      ...(this.#improvementPct ? { improvements_usdc: String(this.#improvements) } : {}),
      firms: this.#firms.map((firm) => ({
        payroll_due_usdc: String(firm.due), payroll_usdc: String(firm.payroll), payroll_arrears_usdc: String(firm.due - firm.payroll),
        payroll_misses: firm.payrollMisses, spending_usdc: String(firm.spending),
        spending_arrears_usdc: String(firm.spendingDue - firm.spending), spending_misses: firm.spendingMisses,
        ...(this.#improvementPct ? { improvements_usdc: String(firm.improvements) } : {}),
      })),
    };
  }
}
