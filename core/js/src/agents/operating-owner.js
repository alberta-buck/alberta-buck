import { decodeFunctionResult } from "viem";
import { buyBuckExact, netPurchaseFromReceipt } from "../market.js";
import { observeNetMarket } from "../net-market-quote.js";
import { TransactionReverted } from "../session.js";

const RAW = 1_000_000n, Q = 10n ** 36n, BP = 10_000n, PPM = 1_000_000n;
const MIN_DISCOUNT_BP = 200n, DEPTH_BP = 50n, CASH_DAYS = 30n;
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const excess = (a, b) => a > b ? a - b : 0n;
const shares = [100n, 75n, 50n, 25n, 10n];

export function operatingOwnerReservePct(scenario) {
  const pct = scenario["scenario.operating_owner_reserve_pct"] ?? 0;
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
    throw new Error("operating_owner_reserve_pct must be an integer from 0 to 100");
  }
  return pct;
}

/** Raw six-decimal units. The live parity mark is the value of extinguished
 * BUCK debt. The bid requires a 2% discount on net BUCK including fees and
 * curve impact. A same-block guard simulation must satisfy the bid. */
export function operatingOwnerBids({ initial_reserve_usdc, spent_usdc, cash_usdc, principal_buck,
  depth_net_buck, working_buck, fair_num, fair_den, marginal_num, marginal_den }) {
  const budget = min(excess(initial_reserve_usdc, spent_usdc), cash_usdc, initial_reserve_usdc / CASH_DAYS);
  if (!budget || !principal_buck || fair_num <= 0n || fair_den <= 0n || marginal_num <= 0n || marginal_den <= 0n) return [];
  const num = fair_num * (BP - MIN_DISCOUNT_BP), den = fair_den * BP;
  if (marginal_num * den >= marginal_den * num) return [];
  // Daily cash and active net depth bound the purchase, separate from any
  // owned BUCK carried forward from earlier refunds or fractional deliveries.
  const size = min(excess(principal_buck + 1n, working_buck), depth_net_buck * DEPTH_BP / BP, budget * den / num);
  return [...new Set(shares.map((share) => size * share / 100n))].filter((amount) => amount >= RAW)
    .map((purchase_buck) => ({ purchase_buck, max_usdc: min(budget, purchase_buck * num / den),
      principal_buck: min(principal_buck, purchase_buck + working_buck - 1n) }))
    .filter((bid) => bid.max_usdc > 0n && bid.principal_buck > 0n);
}

/** One pooled legacy property facility. The only cash available to bid is
 * the designated part of its already-settled sales, capped by actual cash
 * above the encumbered balance. A positive purchase never creates BUCK. */
export class LegacyPropertyOwner {
  constructor(opening, reservePct) {
    this.address = opening.issuer.address;
    this.id = BigInt(opening.issuer.credit_id);
    const cash = BigInt(opening.settled_usdc);
    const pct = operatingOwnerReservePct({ "scenario.operating_owner_reserve_pct": reservePct });
    const reserve = cash * BigInt(pct) / 100n;
    this.book = {
      address: this.address, credit_id: this.id, reserve_pct: pct,
      initial_reserve_usdc: reserve, encumbered_usdc: cash - reserve, cash_usdc: cash,
      remaining_reserve_usdc: reserve, spent_usdc: 0n, bought_buck: 0n, retired_buck: 0n, relief_scaled: 0n,
      premium_refund_buck: 0n, owner_cost_scaled: 0n, principal_buck: BigInt(opening.issuer.liability_buck),
      activated_buck: BigInt(opening.issuer.activated_buck), working_buck: 0n,
      credit_limit_buck: null, last_day: null, status: pct ? "ready" : "passive",
      reference: null, last_purchase: null, last_retirement: null,
    };
    this.target = 0n;
    this.pendingBuy = null;
    this.pendingReduction = null;
  }

  snapshot() { return { ...this.book }; }

  async refresh(world) {
    const { session, buck, usdc, netCreditOps: ops } = world;
    const [facility, cash, limit] = await Promise.all([
      ops.facility(this.id), session.call(usdc, "balanceOf", [this.address]),
      session.call(buck, "creditLimit", [this.address]),
    ]);
    if (facility.owner.toLowerCase() !== this.address.toLowerCase()) throw new Error("Legacy property facility changed owner");
    const book = this.book;
    book.principal_buck = facility.issued;
    book.activated_buck = facility.activated;
    book.working_buck = facility.spendable;
    book.credit_limit_buck = limit;
    book.cash_usdc = cash;
    book.remaining_reserve_usdc = min(excess(cash, book.encumbered_usdc),
      excess(book.initial_reserve_usdc, book.spent_usdc));
    return facility;
  }

  recordBuy(trade, bid) {
    if (trade.paid <= 0n || trade.paid > bid.max_usdc || trade.received < bid.purchase_buck) {
      throw new Error("Legacy property purchase receipt is outside its bid");
    }
    this.book.spent_usdc += trade.paid;
    this.book.bought_buck += trade.received;
    this.book.last_purchase = { day: this.book.last_day, paid_usdc: trade.paid, bought_buck: trade.received,
      tx: trade.transactionHash };
    this.target = bid.principal_buck;
    this.pendingBuy = null;
  }

  recordReduction(result) {
    this.book.retired_buck += result.principal;
    this.book.relief_scaled += result.reliefScaled;
    this.book.owner_cost_scaled += result.ownerCostScaled;
    this.book.premium_refund_buck += result.premiumNominal;
    this.book.last_retirement = { day: this.book.last_day, principal_buck: result.principal,
      relief_scaled: result.reliefScaled, owner_cost_scaled: result.ownerCostScaled,
      premium_refund_buck: result.premiumNominal,
      tx: result.receipt.transactionHash };
    this.target = excess(this.target, result.principal);
    this.pendingReduction = null;
  }

  async retire(world, owner) {
    const { session, netCreditOps: ops } = world;
    const deadline = (await session.client.getBlock()).timestamp + 3600n;
    const result = await ops.retireHousehold(owner, [this.id], this.target, deadline);
    for (const settled of result.settlements) this.recordReduction(settled);
    this.book.status = result.retired > 0n ? "retired" : result.status;
    if (result.status === "authorization-pending") this.pendingReduction = result;
    return this.refresh(world);
  }

  /** Resolve a submitted transaction before any further purchase. A known
   * failed reduction can be retried with the existing BUCK on a later day. */
  async reconcile(world, owner) {
    const { session, netMarket: market, netCreditOps: ops, buck } = world;
    if (this.pendingBuy) {
      const { hash, bid } = this.pendingBuy;
      if (!hash) return false;
      const receipt = await session.client.getTransactionReceipt({ hash }).catch(() => null);
      if (!receipt) return false;
      if (receipt.status === "success") this.recordBuy(netPurchaseFromReceipt(world, market, owner, receipt, hash), bid);
      else this.pendingBuy = null;
    }
    if (this.pendingReduction) {
      const p = this.pendingReduction;
      const hash = p.pendingTransactionHash;
      if (!hash) return false;
      const receipt = await session.client.getTransactionReceipt({ hash }).catch(() => null);
      if (!receipt) return false;
      if (receipt.status === "success" && p.pendingPhase !== "authorization") {
        this.recordReduction(ops.reductionFromReceipt(owner, this.id, p.pendingPrincipal, receipt, hash));
        return true;
      }
      const expected = [p.pendingPrincipal, p.pendingMinimumReliefScaled, p.pendingDeadline];
      const auth = await session.call(buck, "reductionAuthorization", [this.id]);
      if (auth[0] && auth.every((value, i) => value === expected[i])) {
        // Discard a prior authorization only after the receipt is known.
        await ops.cancelReduction(owner, this.id);
      } else if (auth[0]) return false;
      this.pendingReduction = null;
    }
    return true;
  }

  async step(world, day) {
    const book = this.book;
    if (!book.reserve_pct || book.last_day !== null && day <= book.last_day) return this.snapshot();
    book.last_day = day;
    const owner = { address: this.address };
    const { session, buck, usdc, netCreditOps: ops, netMarket: market } = world;
    let facility = await this.refresh(world);
    if (!await this.reconcile(world, owner)) {
      book.status = "receipt-pending";
      return this.snapshot();
    }
    if (!facility.issued) {
      book.status = "paid";
      return this.snapshot();
    }
    // Refunds are spendable BUCK. Use a material remainder to close the
    // facility or when the reserve can no longer finance another order.
    if (!this.target && facility.spendable >= RAW
        && (!book.remaining_reserve_usdc || facility.spendable > facility.issued)) {
      this.target = min(facility.issued, facility.spendable - 1n);
    }
    if (this.target) {
      // If demurrage trimmed the last few units, actual spendable now governs
      // the retry. Never buy again while a settlement still needs attention.
      const previous = this.target;
      facility = await this.retire(world, owner);
      if (!this.pendingReduction && facility.spendable <= 1n
          && (this.target !== previous || book.status === "owner-funds")) this.target = 0n;
      return this.snapshot();
    }
    if (!book.remaining_reserve_usdc) {
      book.status = "reserve-exhausted";
      return this.snapshot();
    }
    const blockNumber = (await session.client.getBlock()).number;
    const at = (contract, fn, args = []) => session.call(contract, fn, args, { blockNumber });
    const parity = world.machine?.parity;
    const value = parity && await at(parity, "fresh") ? await at(parity, "valueUsdc") : 0n;
    if (!value) {
      book.reference = null;
      book.status = "reference-unavailable";
      return this.snapshot();
    }
    const fair = { num: value, den: 10n ** 18n, basis: "fresh basket reference in USDC" };
    book.reference = { ...fair, block_number: blockNumber };
    const marketQuote = await observeNetMarket(session, buck, usdc, market.pool, market.fee, { blockNumber }).catch(() => null);
    if (!marketQuote?.net_scaled) {
      book.status = "market-unavailable";
      return this.snapshot();
    }
    const { price_num, price_den, reserve_buck, net_scaled, gross_scaled, fee_ppm } = marketQuote;
    const bids = operatingOwnerBids({ ...book, cash_usdc: excess(book.cash_usdc, book.encumbered_usdc),
      depth_net_buck: reserve_buck * net_scaled / gross_scaled, fair_num: fair.num, fair_den: fair.den,
      marginal_num: price_num * gross_scaled * PPM, marginal_den: price_den * net_scaled * (PPM - fee_ppm),
    });
    book.status = bids.length ? "quote-unavailable" : "waiting";
    if (!bids.length) return this.snapshot();
    const [authorized] = await at(buck, "reductionAuthorization", [this.id]);
    if (authorized) {
      book.status = "authorization-pending";
      return this.snapshot();
    }
    let approved = await at(usdc, "allowance", [this.address, market.guard.address]);
    const refundable = facility.premiumNominal ? min(...await Promise.all([
      at(buck, "balanceOf", [facility.insurerPool]),
      at(buck, "allowance", [facility.insurerPool, buck.address]),
    ])) : 0n;
    for (const bid of bids) {
      // Price the actual insured facility first. The planned purchase
      // finances its principal even with zero relief and zero refund.
      const reductionQuote = await ops.quoteReduction(this.id, bid.principal_buck).catch(() => null);
      if (!reductionQuote || reductionQuote[2]) continue;
      const refund = facility.premiumNominal * bid.principal_buck / facility.issued;
      if (refund > refundable) continue;
      if (approved < bid.max_usdc) {
        const receipt = await market.execute(owner, usdc, "approve", [market.guard.address, book.remaining_reserve_usdc],
          { tag: "legacy-owner:approve" });
        if (receipt.status !== "success") throw new Error("Legacy property owner approval failed");
        approved = book.remaining_reserve_usdc;
      }
      const args = [market.pool.address, bid.purchase_buck, bid.max_usdc, this.address, 0n];
      let quote;
      try {
        quote = decodeFunctionResult({ abi: market.guard.abi, functionName: "buyExactOutput",
          data: await market.simulate(owner, market.guard, "buyExactOutput", args) });
      } catch { continue; }
      if (quote[0] <= 0n || quote[0] > bid.max_usdc || quote[2] < bid.purchase_buck * Q) continue;
      let trade;
      try {
        trade = await buyBuckExact(world, market, owner, bid.purchase_buck, bid.max_usdc);
      } catch (err) {
        if (!(err instanceof TransactionReverted)) this.pendingBuy = { hash: err.transactionHash, bid };
        book.status = this.pendingBuy ? "purchase-pending" : "purchase-reverted";
        break;
      }
      this.recordBuy(trade, bid);
      await this.retire(world, owner);
      return this.snapshot();
    }
    return this.snapshot();
  }
}
