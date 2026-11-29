// Visitor-directed savings use the same holder and authenticated transaction
// cursor as the featured household's automatic decisions.
import { basketOps } from "../agents/net-household.js";
import { observeNetMarket, netPurchaseExpected } from "../net-market-quote.js";

const SLIPPAGE_BP = 50;
const minimum = (quoted) => quoted * BigInt(10_000 - SLIPPAGE_BP) / 10_000n;
const positive = (value) => {
  if (typeof value !== "string" || !/^\d{1,78}$/.test(value) || BigInt(value) <= 0n) {
    throw new Error("Enter a positive amount or receipt number");
  }
  return BigInt(value);
};

export async function readHouseholdWallet(sim) {
  const a = sim.pop.featured;
  if (!a?.started) return null;
  const w = sim.world, m = a.refinanceMachine, owner = w.holderAddress(a.account);
  const { number } = await w.session.client.getBlock();
  if (a.latestMark?.blockNumber !== number) a.latestMark = await w.households.mark(a);
  const mark = a.latestMark, cash = mark.cash;
  const positions = new Map(mark.basketPositions.map((p) => [p.tokenId, p]));
  const manualMark = mark.basketPositions.reduce((sum, p) => sum + (a.manualSavings.has(p.tokenId) ? p.mark : 0n), 0n);
  return { owner, member: a.member, role: a.p.role, label: sim.householdLabel(a), block: String(mark.blockNumber),
    cash: String(cash), buck: String(mark.held), available: String(cash > a.buffer ? cash - a.buffer : 0n),
    statement: mark.statement, principal: String(mark.drawn), action: a.lastAction, error: a.lastError,
    buckCash: { total: String(mark.buckCash.total), other: String(mark.buckCash.total - mark.held),
      primaryUsd: String(mark.buckCash.primaryUsd), otherUsd: String(mark.buckCash.otherUsd) },
    basket: { basis: String(mark.basketBasis), mark: String(mark.basketMark), manualMark: String(manualMark),
      automaticMark: String(mark.basketMark - manualMark), roi: mark.basketRoi },
    blocked: Boolean(a.exited || m.active || m.settlementDue || m.surplusDue
      || a.calendarMachine.active || a.netRepaymentTarget !== null || a.netUncertain()),
    retry: Boolean(m.surplusDue && m.flow.manual),
    receipts: [...a.manualSavings.values()].map((r) => {
      const holding = positions.get(r.id);
      return { id: String(r.id), day: r.day, usd: String(r.usd), paid: String(r.paid),
        inKind: [...r.inKind].map(([token, amount]) => [token, String(amount)]),
        basis: String(holding?.basis ?? 0n), shares: String(holding?.shares ?? 0n), mark: String(holding?.mark ?? 0n) };
    }),
  };
}

export async function actOnHouseholdWallet(sim, action, input) {
  const a = sim.pop.featured;
  if (!a?.started || a.exited) throw new Error("The featured household has no active wallet");
  if (!["save", "retry", "redeem"].includes(action)) throw new Error("Unknown household wallet action");
  // The household's reconciliation state can change without mining a block.
  a.latestMark = null;
  const w = sim.world, s = w.session, m = a.refinanceMachine, day = sim.day - 1;
  if (m.active || m.settlementDue || a.calendarMachine.active || await a.pendingRepayment(w)
      || a.netRepaymentTarget !== null || a.netUncertain()) {
    throw new Error("The household is finishing another transaction");
  }
  const ctr = m.counters ??= {}, owner = w.holderAddress(a.account);
  if (action === "retry") {
    if (!m.surplusDue || !m.flow.manual) throw new Error("There is no manual basket deposit to retry");
    await m.resumeSurplus(w, day, ctr);
  } else {
    if (m.surplusDue) throw new Error("Finish the pending basket deposit first");
    const amount = positive(input);
    if (action === "save") {
      if (await s.call(w.usdc, "balanceOf", [owner]) < a.buffer + amount) {
        throw new Error("The amount exceeds household USD available after its cash reserve");
      }
      await a.ensureTrading(w);
      const market = await observeNetMarket(s, w.buck, w.usdc, w.poolUB, w.fees.ub);
      const minimumNet = minimum(netPurchaseExpected(market, amount));
      if (!minimumNet) throw new Error("The amount is too small for a BUCK purchase");
      await m.startSurplus(w, { action: "save", cash_buffer: a.buffer,
        reserve_floor: await s.call(w.buck, "balanceOf", [owner]), spend_usdc: amount, minimum_net: minimumNet,
        target_principal: 0n, position_id: 0n, redeem_shares: 0n, minimum_buck: 0n, slippage_bp: SLIPPAGE_BP,
      }, day, ctr, { context: { reason: "manual-savings" } });
    } else {
      const holding = a.book.get(amount);
      if (!a.manualSavings.has(amount) || !holding?.shares) throw new Error("Choose an open manual savings receipt");
      const quote = await basketOps(w).previewRedemption(owner, amount, holding.shares);
      const minimumBuck = minimum(quote.paid);
      if (!minimumBuck) throw new Error("The basket cannot pay this receipt in BUCK at the moment");
      await m.startExit(w, {
        step: "redeem", position_id: amount, shares: holding.shares, minimum_buck: minimumBuck,
      }, day, ctr, { context: { reason: "manual-savings" } });
    }
  }
  const flow = m.flow;
  if (flow.status === "pending" || m.surplusDue && flow.manual) {
    return { message: flow.status === "pending" ? "The wallet transaction is awaiting confirmation."
      : "USD was converted to BUCK. The basket deposit can be retried without buying BUCK again." };
  }
  if (flow.status !== "complete") throw new Error(a.lastError || "The wallet transaction was refused");
  if (action === "redeem") return { message: `Redeemed receipt #${input} into the household wallet.` };
  return { message: flow.manual?.id ? `Saved in BUCK. Receipt #${flow.manual.id}.`
    : "The purchased BUCK remains in the household wallet." };
}
