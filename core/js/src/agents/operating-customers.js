import { TransactionReverted } from "../session.js";

/** A separately funded simulation customer paying for firm output in USDC. */
export class OperatingCustomers {
  #wallet;
  #ready = false;
  #active = false;
  #unverified = false;
  #firms;
  #targets = [];
  #scheduled = 0n;

  constructor(budgetUsdc, days) {
    if (typeof budgetUsdc !== "bigint" || budgetUsdc < 0n || !Number.isSafeInteger(days) || days < 1) {
      throw new Error("Invalid external customer budget or duration");
    }
    this.budgetUsdc = budgetUsdc;
    this.days = days;
    this.receipts = [];
  }

  get paid() { return this.receipts.reduce((sum, amount) => sum + amount, 0n); }
  get remaining() { return this.budgetUsdc - this.paid; }

  async setup(world, wallet) {
    if (this.#wallet) throw new Error("External customer setup already attempted");
    this.#wallet = wallet;
    if (await this.#balance(world, wallet) !== 0n) throw new Error("External customer wallet is already funded");
    if (this.budgetUsdc) await world.fiatIn(wallet.key, this.budgetUsdc, { tag: "operating:customer-funding" });
    if (await this.#balance(world, wallet) !== this.budgetUsdc) throw new Error("External customer funding mismatch");
    this.#ready = true;
  }

  async act(world, firms, shares, elapsed) {
    if (!this.#ready || this.#active || this.#unverified) {
      throw new Error("External customer is not ready to spend");
    }
    if (!Number.isSafeInteger(elapsed) || elapsed < 0 || !firms.length || firms.length !== shares.length
      || shares.some((share) => typeof share !== "bigint" || share <= 0n)) {
      throw new Error("Invalid external customer settlement terms");
    }
    const addresses = firms.map((firm) => firm.address.toLowerCase());
    if (new Set(addresses).size !== addresses.length || addresses.includes(this.#wallet.address.toLowerCase())) {
      throw new Error("External customer requires distinct recipient wallets");
    }
    if (this.#firms) {
      if (addresses.length !== this.#firms.length || addresses.some((address, i) => address !== this.#firms[i])) {
        throw new Error("External customer recipients changed");
      }
    } else {
      this.#firms = addresses;
      this.#targets = firms.map(() => 0n);
      this.receipts = firms.map(() => 0n);
    }

    const due = this.budgetUsdc * BigInt(Math.min(elapsed + 1, this.days)) / BigInt(this.days);
    const delta = due - this.#scheduled;
    if (delta < 0n) throw new Error("External customer settlement moved backwards");
    if (delta > 0n) {
      const totalShare = shares.reduce((sum, share) => sum + share, 0n);
      let remainder = delta;
      for (const [i, share] of shares.entries()) {
        const amount = i === shares.length - 1 ? remainder : delta * share / totalShare;
        this.#targets[i] += amount;
        remainder -= amount;
      }
      this.#scheduled = due;
    }

    this.#active = true;
    try {
      for (const [i, firm] of firms.entries()) {
        const unpaid = this.#targets[i] - this.receipts[i];
        if (unpaid > 0n) await this.#pay(world, firm, unpaid, i);
      }
    } finally {
      this.#active = false;
    }
  }

  #balance(world, wallet) {
    return world.session.call(world.usdc, "balanceOf", [wallet.address]);
  }

  async #pay(world, firm, amount, i) {
    const [before, firmBefore] = await Promise.all([this.#balance(world, this.#wallet), this.#balance(world, firm)]);
    if (before !== this.remaining) throw new Error("External customer budget balance mismatch");

    // Only a confirmed revert can be retried before the outcome is reconciled.
    this.#unverified = true;
    try {
      await world.netMarket.execute(this.#wallet, world.usdc, "transfer", [firm.address, amount],
        { tag: "operating:customer-purchase" });
    } catch (error) {
      if (error instanceof TransactionReverted) this.#unverified = false;
      throw error;
    }
    const [after, firmAfter] = await Promise.all([this.#balance(world, this.#wallet), this.#balance(world, firm)]);
    if (before - after !== amount || firmAfter - firmBefore !== amount) {
      throw new Error("External customer transfer balance mismatch");
    }
    this.receipts[i] += amount;
    this.#unverified = false;
  }
}
