// Opt-in conversion through existing commodity pools. Each holder pays both
// legs itself. A refused second leg leaves the first leg's commodity in the
// holder wallet and its receipt in the route result.
import { maxUint160, maxUint256, maxUint48, parseEventLogs } from "viem";

import { netPurchaseFromReceipt, sellBuck } from "../market.js";
import { netPurchaseExpected, netSaleExpected, observeNetMarket } from "../net-market-quote.js";
import { encodePath, urSwapArgs } from "../router.js";
import { TransactionReceiptPending, TransactionReverted } from "../session.js";
import { isqrt, MAX_SQRT_RATIO, MIN_SQRT_RATIO, Q96 } from "../v3.js";

const PPM = 1_000_000n;
const Q = 10n ** 36n;
const min = (a, b) => a < b ? a : b;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const ordered = (a, b) => a.toLowerCase() < b.toLowerCase();

function output(reserveIn, reserveOut, fee, input) {
  const effective = input * (PPM - fee) / PPM;
  return reserveOut * effective / (reserveIn + effective);
}

// Each leg faces the same participation limit as the direct reserve trade.
// Invert the first leg's output to constrain the input reaching the second.
export function sizeConversionRoute(input, reserveIn, reserveOut, fee, secondCap) {
  let amount = min(input, reserveIn / 400n);
  if (secondCap < reserveOut) {
    const effective = reserveIn * secondCap / (reserveOut - secondCap);
    amount = min(amount, effective * PPM / (PPM - fee));
  }
  return { amount, intermediate: output(reserveIn, reserveOut, fee, amount) };
}

export function bestConversionRoute(quotes, minimumExpected = 0n) {
  let best = null;
  for (const quote of quotes) {
    if (quote.expected > minimumExpected && (!best || quote.expected > best.expected ||
      quote.expected === best.expected && quote.amount < best.amount)) best = quote;
  }
  return best;
}

async function observeCommodity(world, route, blockNumber) {
  const { session } = world;
  const read = (pool, name) => session.call(pool, name, [], { blockNumber });
  const [[sqrt], liquidity, buckLiquidity] = await Promise.all([
    read(route.poolUsdc, "slot0"), read(route.poolUsdc, "liquidity"), read(route.poolBuck, "liquidity"),
  ]);
  if (!sqrt || !liquidity || !buckLiquidity) return null;
  const r0 = liquidity * Q96 / sqrt, r1 = liquidity * sqrt / Q96;
  const [usd, commodity] = ordered(world.usdc.address, route.erc20.address) ? [r0, r1] : [r1, r0];
  if (!usd || !commodity) return null;
  const buck = await observeNetMarket(session, world.buck, route.erc20, route.poolBuck, world.fees.buck, { blockNumber });
  return { usd, commodity, buck };
}

function priceLimit(route, world, quote) {
  const zeroForOne = ordered(route.erc20.address, world.buck.address);
  const sqrt = isqrt(zeroForOne ? quote.price_den : quote.price_num);
  // A 0.5% limit on sqrt price bounds marginal price movement to about 1%.
  if (!zeroForOne) return min(sqrt * 10050n / 10000n + 1n, MAX_SQRT_RATIO - 1n);
  const limit = sqrt * 9950n / 10000n;
  return limit > MIN_SQRT_RATIO ? limit : MIN_SQRT_RATIO + 1n;
}

async function approved(world, wallet, token, amount, guard = null) {
  const { session, netMarket: { permit2, router } } = world;
  const allowance = (spender) => session.call(token, "allowance", [wallet.address, spender]);
  if (guard) return await allowance(guard.address) >= amount;
  const [erc20Allowance, [permitAllowance, expiration], { timestamp }] = await Promise.all([
    allowance(permit2.address), session.call(permit2, "allowance", [wallet.address, token.address, router.address]),
    session.client.getBlock(),
  ]);
  return erc20Allowance >= amount && permitAllowance >= amount && BigInt(expiration) >= timestamp;
}

async function confirmed(world, wallet, target, name, args, tag) {
  const receipt = await world.netMarket.execute(wallet, target, name, args, { expect: "either", tag });
  if (!receipt?.transactionHash) throw new TransactionReceiptPending(null);
  if (receipt.status === "reverted") {
    throw new TransactionReverted(name, world.session.lastRevertReason || "conversion leg refused", receipt);
  }
  if (receipt.status !== "success") throw new TransactionReceiptPending(receipt.transactionHash);
  return receipt;
}

async function exchangeCommodity(world, wallet, route, amount, minimum, buy) {
  const { usdc, router } = world.netMarket;
  const [input, output] = buy ? [usdc, route.erc20] : [route.erc20, usdc];
  const [commands, inputs] = urSwapArgs({ recipient: wallet.address, amount, limit: minimum,
    path: encodePath([input.address, world.fees.usdc, output.address]) });
  const receipt = await confirmed(world, wallet, router, "execute", [commands, inputs],
    `operating:route:${route.sym}:${buy ? "buy-commodity" : "sell-commodity"}`);
  const transfer = (token, from, to) => {
    const events = parseEventLogs({ abi: token.abi, logs: receipt.logs, eventName: "Transfer" })
      .filter((e) => same(e.address, token.address) && same(e.args.from, from) && same(e.args.to, to));
    if (events.length !== 1) throw new Error("conversion commodity transfer evidence missing or ambiguous");
    return events[0].args.value;
  };
  try {
    const paid = transfer(input, wallet.address, route.poolUsdc.address);
    const received = transfer(output, route.poolUsdc.address, wallet.address);
    if (paid <= 0n || paid > amount || received < minimum) throw new Error("conversion commodity fill exceeds its bounds");
    return { paid, received, transactionHash: receipt.transactionHash };
  } catch (error) {
    throw new TransactionReceiptPending(receipt.transactionHash, error);
  }
}

async function buyNet(world, wallet, quote, amount) {
  const { route, minimum, limit } = quote;
  const receipt = await confirmed(world, wallet, route.market.guard, "buyExactInput",
    [route.poolBuck.address, amount, minimum, wallet.address, limit], `operating:route:${route.sym}:buy-buck`);
  try {
    const result = netPurchaseFromReceipt(world, route.market, wallet, receipt, receipt.transactionHash);
    if (result.paid <= 0n || result.paid > amount || result.received < minimum) {
      throw new Error("conversion BUCK fill exceeds its bounds");
    }
    return result;
  } catch (error) {
    throw new TransactionReceiptPending(receipt.transactionHash, error);
  }
}

export async function setupConversionRoutes(world, wallets, artifacts) {
  const { session, netMarket, fees, buck, usdc } = world;
  const approve = (wallet, target, args) => netMarket.execute(wallet, target, "approve", args,
    { tag: "operating:route:approve" });
  const approveRouter = async (wallet, token) => {
    await approve(wallet, token, [netMarket.permit2.address, maxUint256]);
    await approve(wallet, netMarket.permit2, [token.address, netMarket.router.address, maxUint160, maxUint48]);
  };
  const routes = [];
  for (const token of world.tokens) {
    const canonical = await session.call(netMarket.v3f, "getPool", [usdc.address, token.erc20.address, fees.usdc]);
    if (!same(canonical, token.poolUsdc.address)) throw new Error("conversion commodity market is not canonical");
    const guard = await session.deploy(artifacts("BuckNetSwapGuard"),
      [buck.address, token.erc20.address, netMarket.v3f.address], { name: `Conversion guard: ${token.sym}` });
    const market = { ...netMarket, usdc: token.erc20, pool: token.poolBuck, guard, fee: fees.buck,
      execute: (wallet, target, name, args, opts) => netMarket.execute(wallet, target, name, args,
        { ...opts, tag: `operating:route:${token.sym}:sell-buck` }) };
    for (const wallet of wallets) {
      await approveRouter(wallet, token.erc20);
      await approve(wallet, token.erc20, [guard.address, maxUint256]);
    }
    routes.push({ ...token, market });
  }
  return {
    async quote(side, input, directQuote) {
      if (side !== "buy" && side !== "sell") throw new Error("invalid conversion side");
      if (input <= 0n) return [];
      const buy = side === "buy";
      const candidates = await Promise.all(routes.map(async (route) => {
        const blockNumber = directQuote.block_number;
        const observation = await observeCommodity(world, route, blockNumber);
        if (!observation) return null;
        const { usd, commodity, buck } = observation;
        const secondCap = (buy ? buck.reserve_usdc : commodity) / 400n;
        const { amount, intermediate } = buy
          ? sizeConversionRoute(input, usd, commodity, BigInt(fees.usdc), secondCap)
          : sizeConversionRoute(input, buck.reserve_buck, buck.reserve_usdc, buck.fee_ppm, secondCap);
        const expected = buy ? netPurchaseExpected(buck, intermediate)
          : output(commodity, usd, BigInt(fees.usdc), intermediate);
        const directExpected = buy ? netPurchaseExpected(directQuote, amount) : netSaleExpected(directQuote, amount);
        const minimum = expected * 99n / 100n;
        const minimumIntermediate = intermediate * 995n / 1000n;
        if (!minimum || !minimumIntermediate) return null;
        return { side, symbol: route.sym, amount, expected, directExpected, minimum,
          intermediate, minimumIntermediate, secondCap, blockNumber, route,
          limit: buy ? priceLimit(route, world, buck) : null };
      }));
      return candidates.filter(Boolean);
    },
    async execute(wallet, quote) {
      const { side, route, symbol, amount, minimum, minimumIntermediate, secondCap } = quote;
      if (!routes.includes(route)) throw new Error("conversion route was not configured");
      const result = { status: "refused", symbol, paid: 0n, nominalPaid: 0n, received: 0n,
        intermediate: 0n, residual: 0n, hashes: [] };
      const buy = side === "buy";
      if (!await approved(world, wallet, buy ? world.usdc : world.buck, amount)) {
        return { ...result, status: "approval_stalled", approvalStalled: "first" };
      }
      try {
        const first = buy
          ? await exchangeCommodity(world, wallet, route, amount, minimumIntermediate, true)
          : await sellBuck(world, route.market, wallet, amount, { minOut: minimumIntermediate });
        Object.assign(result, { status: "partial", paid: first.paid, nominalPaid: first.nominalPaid ?? first.paid,
          intermediate: first.received, residual: first.received });
        result.hashes.push(first.transactionHash);
        const secondInput = min(first.received, secondCap);
        if (!await approved(world, wallet, route.erc20, secondInput, buy ? route.market.guard : null)) {
          return { ...result, approvalStalled: "second" };
        }
        const second = buy
          ? await buyNet(world, wallet, quote, secondInput)
          : await exchangeCommodity(world, wallet, route, secondInput, minimum, false);
        result.received = second.received;
        result.residual -= second.paid;
        result.status = result.residual || result.nominalPaid < amount ? "partial" : "filled";
        result.hashes.push(second.transactionHash);
      } catch (error) {
        if (!(error instanceof TransactionReverted)) throw error;
        result.hashes.push(error.transactionHash);
        result.refusal = error.message;
      }
      return result;
    },
  };
}
