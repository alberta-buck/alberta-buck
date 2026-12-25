// The basket buys commodities with savers' BUCKs, and arbitrage pays for them
// with the economy's dollars. The people who grow, dig and build those
// commodities live here too, so they spend what they are paid at local firms.
// The arbitrageurs' wallets stand outside the economy, so the dollars return
// as new test USDC, never more than citizens' savings have taken out.
const SPEND_DAYS = 30n;                // sellers spend what they are paid over about a month
const MIN_PAYMENT = 100n * 1_000_000n;

export class CommoditySellers {
  /** `pct` is the share of the basket's purchases made from people who live here. */
  constructor(pct) { Object.assign(this, { pct, seen: 0n, earned: 0n, receipts: [] }); }

  get paid() { return this.receipts.reduce((sum, amount) => sum + amount, 0n); }

  /** `bought` is all that savings have put in the basket so far, in USDC. */
  async step(world, firms, bought) {
    this.earned += (bought - this.seen) * BigInt(this.pct) / 100n;
    this.seen = bought;
    if (!this.receipts.length) this.receipts = firms.map(() => 0n);
    const today = (this.earned - this.paid) / SPEND_DAYS;
    if (today < MIN_PAYMENT) return;
    const total = firms.reduce((sum, firm) => sum + firm.capitalBp, 0n);
    for (const [i, firm] of firms.entries()) {
      const amount = today * firm.capitalBp / total;
      if (!amount) continue;
      await world.fiatIn(firm.wallet.key, amount, { tag: "operating:commodity-sellers" });
      this.receipts[i] += amount;
    }
  }

  frame() { return { sellers_earned_usdc: String(this.earned), sellers_spent_usdc: String(this.paid) }; }
}
