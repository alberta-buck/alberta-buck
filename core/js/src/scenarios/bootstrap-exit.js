// Withdraw the actors that only exist to open the market. Citizens buy the
// BUCK/USDC position at its mark. SimLP spends that money buying back and
// retiring its own BUCK debt. The commodity depositor leaves in kind.
import { encodeFunctionData, encodePacked, keccak256 } from "viem";
import { buyBuck, openTrading } from "../market.js";
import { netPurchaseExpected, observeNetMarket } from "../net-market-quote.js";
import { TransactionReverted } from "../session.js";
import { retirePrincipal } from "../agents/retire-principal.js";
import { fullRangeTicks } from "../v3.js";

const RAW = 1_000_000n, BP = 10_000n, PPM = 1_000_000n, MAX128 = (1n << 128n) - 1n;
const STEP_DAYS = 7, DEPTH_BP = 50n;
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const excess = (a, b) => a > b ? a - b : 0n;

const FIELDS = { bootstrap_exit_days: [0, 0, 3650], bootstrap_exit_start: [1, 1, 3650], bootstrap_floor_pct: [10, 0, 100],
  bootstrap_deposit_surplus: [0, 0, 1] };
export function bootstrapExitSettings(sets) {
  const out = {};
  for (const [name, [fallback, low, high]] of Object.entries(FIELDS)) {
    const value = sets[`scenario.${name}`] ?? fallback;
    if (!Number.isSafeInteger(value) || value < low || value > high) {
      throw new Error(`scenario.${name} must be a whole number from ${low} to ${high}`);
    }
    out[name.slice("bootstrap_".length)] = value;
  }
  return out.exit_days ? out : null;
}

export class BootstrapExit {
  constructor({ exit_days, exit_start, floor_pct, deposit_surplus = 0 }, lender = null) {
    if (deposit_surplus && !lender) throw new Error("Depositing the exit surplus needs local lending");
    this.lender = deposit_surplus ? lender : null;
    this.days = exit_days;
    this.start = exit_start;
    this.floorBp = BigInt(floor_pct) * 100n;
    this.book = { released_buck: 0n, released_usdc: 0n, sold_position_usdc: 0n, fund_usdc: 0n, bought_buck: 0n,
      spent_usdc: 0n, retired_buck: 0n, principal_buck: 0n, handed_liquidity: 0n };
    this.status = "waiting";
  }

  async setup(world, operating) {
    if (!operating?.usdcFlows) throw new Error("The bootstrap exit needs citizens with funded USDC wages");
    const { session, credit, simlp, poolUB, tokens } = world;
    this.operating = operating;
    this.id = await session.call(credit, "tokenOfOwnerByIndex", [simlp.address, 0n]);
    this.lp = await world.proxyFor({ address: "operating:liquidity" });
    await openTrading(world, world.netMarket, { address: simlp.address });
    const position = async (pool, spacing) => {
      const [lo, hi] = fullRangeTicks(spacing);
      const [t0, t1, liquidity] = await Promise.all([session.call(pool, "token0"), session.call(pool, "token1"),
        session.call(pool, "liquidity")]);
      return { pool, lo, hi, t0, t1, liquidity };
    };
    this.ub = await position(poolUB, 10);
    this.commodity = await Promise.all(tokens.map((t) => position(t.poolBuck, 60)));
    for (const p of this.commodity) p.opening = await this.owned(world, p);
    this.ub.opening = await this.owned(world, this.ub);
  }

  async owned(world, p) {
    // Uniswap keys a position by owner and ticks.
    const key = keccak256(encodePacked(["address", "int24", "int24"], [world.simlp.address, p.lo, p.hi]));
    return (await world.session.call(p.pool, "positions", [key]))[0];
  }

  exec(world, contract, name, args) {
    return world.session.send(world.simlp, "exec", [contract.address,
      encodeFunctionData({ abi: contract.abi, functionName: name, args })], { tag: `bootstrap:${name}`, gas: 5_000_000n });
  }

  async balances(world) {
    const { session, buck, usdc, simlp } = world;
    return Promise.all([session.call(buck, "balanceOf", [simlp.address]), session.call(usdc, "balanceOf", [simlp.address])]);
  }

  /** Burn a slice and collect it. Returns the BUCK and USDC that arrived. */
  async withdraw(world, p, amount) {
    const before = await this.balances(world);
    await this.exec(world, p.pool, "burn", [p.lo, p.hi, amount]);
    await this.exec(world, p.pool, "collect", [world.simlp.address, p.lo, p.hi, MAX128, MAX128]);
    const after = await this.balances(world);
    return { buck: excess(after[0], before[0]), usdc: excess(after[1], before[1]) };
  }

  async retire(world, limit) {
    const { simlp, netCreditOps: ops } = world;
    const f = await ops.facility(this.id);
    const amount = min(f.issued, excess(f.spendable, 1n), limit);
    if (amount < RAW) return;
    const done = await retirePrincipal(world, { address: simlp.address }, this.id, amount);
    this.book.retired_buck += done.retired;
    this.status = done.status;
  }

  /** Citizens pay the position's mark and an identical one opens in their name. */
  async handOver(world, target) {
    const p = this.ub, owned = await this.owned(world, p);
    let slice = excess(owned, target);
    if (!slice) return;
    const { session, buck, usdc, simlp, netMarket } = world;
    const q = await observeNetMarket(session, buck, usdc, netMarket.pool, netMarket.fee);
    const total = await session.call(p.pool, "liquidity");
    const mark = 2n * q.reserve_usdc * slice / total;
    const saved = this.operating.usdcFlows.reservedCash;
    if (saved < mark) slice = slice * saved / mark;
    if (slice <= 0n || mark < RAW) return;
    const out = await this.withdraw(world, p, slice);
    const value = out.usdc + out.buck * q.price_num / q.price_den;
    const paid = await this.operating.usdcFlows.release(world, this.operating.citizen, simlp, value);
    const share = value ? min(BP * BP, paid * BP * BP / value) : 0n;
    const buckPart = out.buck * share / (BP * BP), usdcPart = out.usdc * share / (BP * BP);
    if (buckPart) await this.exec(world, buck, "transfer", [this.lp.address, buckPart]);
    if (usdcPart) await this.exec(world, usdc, "transfer", [this.lp.address, usdcPart]);
    // The pool pays out BUCK net of the demurrage it has accrued, but a new
    // position is charged the nominal amount. Size it from the cash in hand.
    const [heldBuck, heldUsdc] = await Promise.all([session.call(buck, "balanceOf", [this.lp.address]),
      session.call(usdc, "balanceOf", [this.lp.address])]);
    const minted = min(heldBuck * total / q.reserve_buck, heldUsdc * total / q.reserve_usdc) * 9_990n / BP;
    if (minted) await session.send(this.lp, "mint", [p.pool.address, p.lo, p.hi, minted, p.t0, p.t1],
      { tag: "bootstrap:community-mint", gas: 3_000_000n });
    this.book.released_buck += out.buck;
    this.book.released_usdc += out.usdc;
    this.book.sold_position_usdc += paid;
    this.book.handed_liquidity += minted;
    // Only money received for the position may buy BUCK, never the pool
    // fixture's synthetic inventory.
    this.book.fund_usdc += paid + out.usdc - usdcPart;
  }

  async buyBack(world, day) {
    const f = await world.netCreditOps.facility(this.id);
    const owed = excess(f.issued, f.spendable);
    if (!owed || this.book.fund_usdc < RAW) return;
    const { session, buck, usdc, simlp, netMarket } = world;
    const q = await observeNetMarket(session, buck, usdc, netMarket.pool, netMarket.fee);
    const parity = world.machine.parity;
    const fair = await session.call(parity, "fresh") ? await session.call(parity, "valueUsdc") : 0n;
    const premium = fair ? q.price_num * 10n ** 18n * PPM / (q.price_den * fair) - PPM : 0n;
    // Even pace over the days left, up to three times faster when BUCK is
    // cheap and a quarter of it when dear.
    const left = BigInt(Math.max(1, Math.min(60, this.start + this.days - day)));
    const paceBp = premium >= 10_000n ? 2_500n : premium >= 0n ? BP - 7_500n * premium / 10_000n
      : BP + 20_000n * min(-premium, 20_000n) / 20_000n;
    const spend = min(this.book.fund_usdc, this.book.fund_usdc / left * paceBp / BP, q.reserve_usdc * DEPTH_BP / BP);
    if (spend < 100n * RAW) return;
    try {
      const trade = await buyBuck(world, netMarket, { address: simlp.address }, spend,
        { minOut: netPurchaseExpected(q, spend) * 99n / 100n });
      this.book.fund_usdc -= trade.paid;
      this.book.spent_usdc += trade.paid;
      this.book.bought_buck += trade.received;
    } catch (error) {
      if (!(error instanceof TransactionReverted)) throw error;
    }
  }

  async step(world, day, depositor) {
    if (day < this.start) return;
    if (day === this.start) {
      if (depositor && !depositor.plan && depositor.positions.length) {
        const shares = depositor.positions.reduce((sum, p) => sum + BigInt(p.shares), 0n);
        const daily = shares * (BP - this.floorBp) / (BP * BigInt(this.days));
        if (daily) depositor.plan = { action: "inkind", amount: String(daily), discountBp: 0, days: this.days };
      }
      await this.retire(world, MAX128);           // idle BUCK first
    }
    const elapsed = Math.min(day - this.start, this.days);
    if (elapsed && (elapsed % STEP_DAYS === 0 || elapsed === this.days) && day <= this.start + this.days) {
      const left = (opening, floorBp) => opening - opening * (BP - floorBp) * BigInt(elapsed) / (BP * BigInt(this.days));
      await this.handOver(world, left(this.ub.opening, 0n));
      for (const p of this.commodity) {
        const slice = excess(await this.owned(world, p), left(p.opening, this.floorBp));
        if (slice) this.book.released_buck += (await this.withdraw(world, p, slice)).buck;
      }
    }
    await this.buyBack(world, day);
    await this.retire(world, MAX128);
    await this.depositSurplus(world);
  }

  /** With its BUCK debt gone, SimLP lends what is left through the local lender. */
  async depositSurplus(world) {
    const amount = this.book.fund_usdc;
    if (!this.lender || amount < RAW || (await world.netCreditOps.facility(this.id)).issued) return;
    await this.exec(world, world.usdc, "transfer", [this.lender.wallet.address, amount]);
    this.lender.deposited(amount);
    this.book.fund_usdc = 0n;
    this.book.deposited_usdc = (this.book.deposited_usdc ?? 0n) + amount;
  }

  async frame(world) {
    const f = await world.netCreditOps.facility(this.id);
    this.book.principal_buck = f.issued;
    return { status: this.status, simlp_liquidity: String(await this.owned(world, this.ub)),
      ...Object.fromEntries(Object.entries(this.book).map(([key, value]) => [key, String(value)])) };
  }
}
