// A lender inside the economy. Repaid principal becomes cash to lend again:
// first to property buyers at closing, then to owners who pay local firms to
// build. It creates no money. A buyer's shortfall comes from outside lenders.
// Money no owner wants to borrow can go back to savers.
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const excess = (a, b) => a > b ? a - b : 0n;
const RETURN_WEEKS = 13n;              // hand back idle cash over about a quarter
const PACE_DAYS = 30n;                // lend out idle cash over about a month

/** Most a cohort may borrow to build. The work adds its cost to accepted
 *  collateral. Total debt may not exceed the original loan to value. */
export function buildingLoan({ debt, collateral, ltvPct }) {
  if (ltvPct >= 100n) return 0n;
  return excess(collateral * ltvPct / 100n, debt) * 100n / (100n - ltvPct);
}

export class LocalLender {
  constructor() { this.book = { received_usdc: 0n, deposits_usdc: 0n, buyers_usdc: 0n, building_usdc: 0n, returned_usdc: 0n }; }

  async setup(world) {
    const key = { address: "operating:local-lender" };
    this.wallet = { key, address: (await world.proxyFor(key)).address };
  }

  get cash() { return this.book.received_usdc + this.book.deposits_usdc - this.book.buyers_usdc - this.book.building_usdc - this.book.returned_usdc; }

  async receive(world, from, amount) {
    if (amount <= 0n) return;
    await world.netSettlementOps.payExact(from, this.wallet.address, amount);
    this.book.received_usdc += amount;
  }

  /** Record money a depositor has already sent. The lender owes it back. */
  deposited(amount) { this.book.deposits_usdc += amount; }

  async #lend(world, to, amount, field) {
    if (amount <= 0n) return 0n;
    await world.netSettlementOps.payExact(this.wallet.address, to, amount);
    this.book[field] += amount;
    return amount;
  }

  /** Fund part or all of a closing. Returns what the lender could pay. */
  buyer(world, to, cost) { return this.#lend(world, to, min(cost, this.cash), "buyers_usdc"); }

  /** Pay a builder directly on an owner's behalf. `share` splits the month's lending among cohorts. */
  build(world, firm, limit, days, share) {
    return this.#lend(world, firm, min(limit, this.cash * days / (PACE_DAYS * share)), "building_usdc");
  }

  /** Pay savers this week's part of the cash beyond what owners could `borrow`. */
  giveBack(world, savers, borrow) { return this.#lend(world, savers, excess(this.cash, borrow) / RETURN_WEEKS, "returned_usdc"); }

  async frame(world) {
    const held = await world.session.call(world.usdc, "balanceOf", [this.wallet.address]);
    if (held !== this.cash) throw new Error("Local lender cash does not reconcile");
    return { cash_usdc: String(held), ...Object.fromEntries(Object.entries(this.book).filter(([k, v]) => v || k !== "returned_usdc").map(([k, v]) => [k, String(v)])) };
  }
}
