import { decodeFunctionResult } from "viem";
import { buyBuckExact } from "../market.js";
import { observeNetMarket, netPurchaseExpected } from "../net-market-quote.js";
import { TransactionReverted } from "../session.js";

const BP = 10_000n, Q = 10n ** 36n;
const min = (a, b) => a < b ? a : b;
const shares = [100n, 75n, 50n, 25n, 10n];

/** Buy BUCK for an ordinary, already-funded SimLP proxy when its net market
 * price is at least `discountBp` below the fresh basket reference. */
export async function buyDiscountedBuck(world, proxy, budget, discountBp) {
  if (typeof budget !== "bigint" || budget < 0n || typeof discountBp !== "bigint"
      || discountBp < 0n || discountBp >= BP) throw new Error("invalid savings purchase bounds");
  if (!proxy?.address) throw new Error("savings purchase needs a funded SimLP proxy");
  if (!budget) return { status: "No purchase budget", paid: 0n, received: 0n };

  const { session, buck, usdc, netMarket: market } = world;
  const blockNumber = (await session.client.getBlock()).number;
  const at = (contract, fn, args = []) => session.call(contract, fn, args, { blockNumber });
  const parity = world.machine?.parity;
  if (!parity || !await at(parity, "fresh")) return { status: "Fresh basket reference unavailable", paid: 0n, received: 0n };
  const value = await at(parity, "valueUsdc");
  if (value <= 0n) return { status: "Fresh basket reference unavailable", paid: 0n, received: 0n };

  const cash = await at(usdc, "balanceOf", [proxy.address]);
  const spend = min(budget, cash);
  if (!spend) return { status: "USDC reserve exhausted", paid: 0n, received: 0n };
  let quote;
  try { quote = await observeNetMarket(session, buck, usdc, market.pool, market.fee, { blockNumber }); }
  catch { return { status: "Net market quote unavailable", paid: 0n, received: 0n }; }
  if (!quote.net_scaled) return { status: "Net market has no active net depth", paid: 0n, received: 0n };

  const depthNet = quote.reserve_buck * quote.net_scaled / quote.gross_scaled * 50n / BP;
  // Leave a few micro-USDC for rounding up the exact-output quote.
  const affordable = netPurchaseExpected(quote, spend > 3n ? spend - 3n : spend);
  const netCap = min(depthNet, affordable);
  if (!netCap) return { status: "Budget or 0.5% net market depth is too small", paid: 0n, received: 0n };
  const limit = value * (BP - discountBp);
  if (quote.price_num * quote.gross_scaled * 1_000_000n * 10n ** 18n * BP >=
      quote.price_den * quote.net_scaled * (1_000_000n - quote.fee_ppm) * limit) {
    return { status: "Waiting for the requested discount", paid: 0n, received: 0n };
  }
  // A simulation of the guard runs transferFrom too. Approve before quoting.
  if (await at(usdc, "allowance", [proxy.address, market.guard.address]) < spend) {
    await market.execute(proxy, usdc, "approve", [market.guard.address, cash],
      { tag: "savings-depositor:approve" });
  }
  for (const share of shares) {
    const desiredNet = netCap * share / 100n;
    // buyExactOutput takes NET BUCK. Bound the actual transaction too.
    const maxPaid = min(spend, desiredNet * limit / (10n ** 18n * BP));
    if (!maxPaid) continue;
    const args = [market.pool.address, desiredNet, maxPaid, proxy.address, 0n];
    let data;
    try { data = await market.simulate(proxy, market.guard, "buyExactOutput", args); }
    catch { continue; }
    const [paid, , net] = decodeFunctionResult({ abi: market.guard.abi, functionName: "buyExactOutput", data });
    if (paid <= 0n || paid > maxPaid || net < desiredNet * Q) continue;
    try {
      const trade = await buyBuckExact(world, market, proxy, desiredNet, maxPaid);
      if (trade.paid <= 0n || trade.paid > maxPaid || trade.received < desiredNet) {
        throw new Error("Purchase receipt is outside the net discount order");
      }
      return { status: share < 100n || depthNet < affordable || budget > cash
        ? "Partial purchase" : "Purchased", paid: trade.paid, received: trade.received };
    } catch (err) {
      if (!(err instanceof TransactionReverted)) throw err;
    }
  }
  return { status: "No quote met the discount and depth limits", paid: 0n, received: 0n };
}
