// A separate simulation-only wallet for the ordinary opening depositor.
// Until the first instruction there are no new EVM transactions. Its USDC
// endowment is external, finite and brought on chain only once.
import { decodeFunctionResult, parseAbi, parseEventLogs } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { netTransferValue } from "../net-world.js";
import { buyDiscountedBuck } from "./savings-depositor-buy.js";

const nftAbi = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function transferFrom(address,address,uint256)",
]);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const min = (a, b) => a < b ? a : b;
const refusal = (status) => ({ status, paid: 0n, received: 0n });

export class OpeningDepositor {
  constructor(reserve) {
    this.reserve = reserve;
    this.spent = this.bought = this.withdrawn = this.retired = 0n;
    this.plan = this.last = this.proxy = null;
    this.positions = [];
    this.blocked = false;
  }

  schedule(order, snapshot) {
    if (!snapshot) throw new Error("Wait for the first opening depositor statement");
    const { action, amount, days, discountBp = 0 } = order ?? {};
    if (action === "cancel") this.plan = null;
    else {
      if (this.blocked) throw new Error("Unconfirmed operation. Start a new world before placing another order.");
      if (!["buy", "withdraw", "inkind"].includes(action) || typeof amount !== "string" || !/^[1-9]\d{0,24}$/.test(amount)
          || !Number.isSafeInteger(days) || days < 1 || days > 3650
          || !Number.isSafeInteger(discountBp) || discountBp < 0 || discountBp > 9999) {
        throw new Error("Invalid depositor order");
      }
      if (this.plan) throw new Error("Cancel the existing schedule first");
      this.plan = { action, amount, days, discountBp };
    }
    return { ...snapshot, plan: this.plan };
  }

  /** Leave in kind across as many receipts as the day's amount needs. */
  async withdrawInKind(w, amount) {
    let paid = 0n, received = 0n, status = "No opening shares left";
    for (const position of [...this.positions]) {
      if (paid >= amount) break;
      const out = await this.withdraw(w, amount - paid, true, position);
      status = out.status;
      if (!out.paid) break;
      paid += out.paid;
      received += out.received;
    }
    return { status: paid && paid < amount ? "Partial withdrawal" : status, paid, received };
  }

  async withdraw(w, amount, inKind = false, position = this.positions[0]) {
    if (!position) return refusal("No opening shares left");
    const { session: s, basket, netMarket: market } = w;
    const id = BigInt(position.id), holder = this.proxy.address;
    const nft = s.contractAt(nftAbi, await s.call(basket, "receipt"));
    const owner = await s.call(nft, "ownerOf", [id]);
    // Only move the receipt being managed. A transfer to the dedicated
    // proxy leaves its economic owner and the pool's liquidity unchanged.
    if (same(owner, s.account.address)) {
      await s.send(nft, "transferFrom", [owner, holder, id], { tag: "opening:take-custody" });
    } else if (!same(owner, holder)) return refusal("Receipt changed owner");
    const [before] = await s.call(basket, "holdings", [id]);
    const shares = min(amount, before);
    let quote;
    if (inKind) quote = [id, 0n, shares];
    else try {
      const data = await market.simulate(holder, basket, "redeemShares", [id, shares, 0n]);
      quote = decodeFunctionResult({ abi: basket.abi, functionName: "redeemShares", data });
    } catch { return refusal("No executable withdrawal quote"); }
    if (!inKind && (!quote[1] || !quote[2])) return refusal("No BUCK payout available");
    const floor = quote[1] - quote[1] / 200n;
    const receipt = await market.execute(holder, basket, inKind ? "redeemInKind" : "redeemShares", inKind ? [id, shares] : [id, shares, floor],
      { tag: "opening:withdraw", expect: "either", ...(inKind ? { gas: 25_000_000n } : {}) });
    if (receipt.status === "reverted") return refusal("Basket refused withdrawal");
    const events = parseEventLogs({ abi: basket.abi, logs: receipt.logs, eventName: "PositionReduced" })
      .filter((e) => same(e.address, basket.address));
    const e = events[0]?.args;
    const [remaining] = await s.call(basket, "holdings", [id]);
    const net = netTransferValue(w.buck, receipt, basket.address, holder).netScaled / 10n ** 36n;
    if (receipt.status !== "success" || events.length !== 1 || !same(e.who, holder)
        || e.receiptId !== id || e.requestedShares !== shares || e.sharesRetired <= 0n
        || e.sharesRetired > shares || e.sharesRemaining !== remaining || before - remaining !== e.sharesRetired
        || e.paid !== net || net < floor) throw new Error("Withdrawal receipt disagrees with settlement");
    return { status: e.sharesRetired < amount ? "Partial withdrawal" : "Withdrawn",
      paid: e.sharesRetired, received: net };
  }

  async step(w, day) {
    if (!this.plan) return;
    const { action, amount, discountBp, days } = this.plan;
    this.plan = days > 1 ? { ...this.plan, days: days - 1 } : null;
    try {
      if (!this.proxy) {
        const key = privateKeyToAccount(generatePrivateKey());
        this.proxy = await w.proxyFor(key);
        if (this.reserve) await w.fiatIn(key, this.reserve, { tag: "opening:external-reserve" });
      }
      const supply = () => w.session.call(w.buck, "totalSupply");
      const beforeSupply = await supply();
      const result = action === "buy"
        ? await buyDiscountedBuck(w, this.proxy, BigInt(amount), BigInt(discountBp))
        : await (action === "inkind" ? this.withdrawInKind(w, BigInt(amount)) : this.withdraw(w, BigInt(amount)));
      if (action === "buy") {
        this.spent += result.paid;
        this.bought += result.received;
      } else {
        this.retired += result.paid;
        this.withdrawn += result.received;
      }
      this.last = { day, action, status: result.status, paid: String(result.paid), received: String(result.received),
        supplyDelta: String(await supply() - beforeSupply) };
    } catch (error) {
      // Never replay a payment if the outcome or its evidence is uncertain.
      this.plan = null;
      this.blocked = true;
      console.warn("Opening depositor stopped", error);
      this.last = { day, action, status: "Unconfirmed operation. Schedule stopped. Start a new world to trade again." };
    }
  }

  async statement(w, frame, positions) {
    const ownership = frame.basket_ownership;
    if (!ownership) return null;
    this.positions = positions;
    const shares = BigInt(ownership.shares.deployer ?? 0);
    const total = BigInt(ownership.totalShares);
    const mark = (n) => total ? n * BigInt(ownership.equityBuck) / total : 0n;
    const [cashUsdc, cashBuck] = this.proxy ? await Promise.all([
      w.session.call(w.usdc, "balanceOf", [this.proxy.address]),
      w.session.call(w.buck, "netBalanceOf", [this.proxy.address]),
    ]) : [this.reserve, 0n];
    return {
      shares: String(shares), markBuck: String(mark(shares)), cashUsdc: String(cashUsdc), cashBuck: String(cashBuck),
      netWorthUsdc: String(cashUsdc + (cashBuck + mark(shares)) * BigInt(frame.buck_usd) / 1_000_000n),
      spentUsdc: String(this.spent), boughtBuck: String(this.bought), withdrawnBuck: String(this.withdrawn),
      retiredShares: String(this.retired), plan: this.plan, last: this.last,
      positions: positions.map(({ id, symbol, shares }) => ({ id, symbol, shares, markBuck: String(mark(BigInt(shares))) })),
    };
  }
}
