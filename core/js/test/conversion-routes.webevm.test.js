import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { bestConversionRoute, setupConversionRoutes, sizeConversionRoute } from "../src/agents/conversion-routes.js";
import { OperatingEconomy, operatingSettings } from "../src/agents/operating-economy.js";
import { openTrading } from "../src/market.js";
import { observeNetMarket } from "../src/net-market-quote.js";
import { nodeWebevmSession } from "../src/nodefs.js";
import { buildEquilibriumWorld } from "../src/scenarios/eqworld.js";

let identity;
try { identity = await import("../src/identity.js"); } catch { /* node kernel not built */ }
const bundle = new URL("../artifacts/bundle.mjs", import.meta.url);
const skip = !identity ? "identity kernel not built" : !existsSync(bundle) ? "sandbox artifacts not built" : false;
const RAW = 1_000_000n;

test("route sizing limits both pool inputs using raw commodity units", () => {
  const usd = 400_000_000_000n, commodity = 200_000n * 10n ** 18n;
  const secondCap = 100n * 10n ** 18n;
  const first = sizeConversionRoute(5000n * RAW, usd, commodity, 3000n, secondCap);
  assert.ok(first.amount < usd / 400n);
  assert.ok(first.intermediate <= secondCap && first.intermediate > secondCap * 99n / 100n);
  const quotes = [{ expected: 100n, amount: 100n }, { expected: 110n, amount: 95n }, { expected: 110n, amount: 80n }];
  assert.equal(bestConversionRoute(quotes), quotes[2]);
  assert.equal(bestConversionRoute(quotes, 110n), null);
});

test("holder-paid commodity routes use both live pools and keep a refused leg's proceeds", { skip }, async () => {
  const { artifact } = await import(bundle);
  const session = await nodeWebevmSession({ blockSeconds: 1 });
  const urArtifact = JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url)));
  const world = await buildEquilibriumWorld(session, artifact,
    { identity, urArtifact, wheelArb: false, targetBuck: 1_000_000n * RAW });
  const key = { address: "test:conversion" };
  const wallet = await world.proxyFor(key);
  await openTrading(world, world.netMarket, wallet);
  await world.fiatIn(key, 100_000n * RAW);
  const routes = await setupConversionRoutes(world, [wallet], artifact);
  const direct = () => observeNetMarket(session, world.buck, world.usdc, world.poolUB, world.fees.ub);
  const balance = (token) => session.call(token, "balanceOf", [wallet.address]);
  const spot = async (pool) => (await session.call(pool, "slot0"))[0];

  const before = await direct();
  const purchase = bestConversionRoute(await routes.quote("buy", 10n * RAW, before));
  assert.equal(purchase.blockNumber, before.block_number);
  const pools = [world.poolUB, purchase.route.poolUsdc, purchase.route.poolBuck];
  const prices = await Promise.all(pools.map(spot));
  const cash = await balance(world.usdc);
  const bought = await routes.execute(wallet, purchase);
  assert.equal(bought.status, "filled");
  assert.equal(bought.hashes.length, 2);
  assert.equal(bought.paid, purchase.amount);
  assert.ok(bought.received >= purchase.minimum);
  assert.equal(await balance(world.usdc), cash - bought.paid);
  assert.equal(await balance(purchase.route.erc20), 0n);
  const after = await Promise.all(pools.map(spot));
  assert.equal(after[0], prices[0]);
  assert.notEqual(after[1], prices[1]);
  assert.notEqual(after[2], prices[2]);

  const sale = bestConversionRoute(await routes.quote("sell", bought.received / 2n, await direct()));
  const sold = await routes.execute(wallet, sale);
  assert.equal(sold.status, "filled");
  assert.equal(sold.hashes.length, 2);
  assert.equal(sold.paid, sale.amount);
  assert.ok(sold.received >= sale.minimum);
  assert.equal(await balance(world.usdc), cash - bought.paid + sold.received);

  const next = bestConversionRoute(await routes.quote("buy", 10n * RAW, await direct()));
  const failed = await routes.execute(wallet, { ...next, minimum: next.expected * 2n });
  assert.equal(failed.status, "partial");
  assert.ok(failed.refusal);
  assert.equal(failed.hashes.length, 2);
  assert.equal(failed.received, 0n);
  assert.equal(failed.residual, failed.intermediate);
  assert.equal(await balance(next.route.erc20), failed.residual);
  assert.equal(await balance(world.usdc), cash - bought.paid + sold.received - failed.paid);

  const approvalQuote = bestConversionRoute(await routes.quote("buy", 10n * RAW, await direct()));
  await world.netMarket.execute(wallet, approvalQuote.route.erc20, "approve", [approvalQuote.route.market.guard.address, 0n]);
  const stalledSecond = await routes.execute(wallet, approvalQuote);
  assert.equal(stalledSecond.status, "partial");
  assert.equal(stalledSecond.approvalStalled, "second");
  assert.equal(stalledSecond.hashes.length, 1);
  assert.equal(stalledSecond.received, 0n);
  await world.netMarket.execute(wallet, world.usdc, "approve", [world.permit2.address, 0n]);
  const stalledFirst = await routes.execute(wallet, approvalQuote);
  assert.equal(stalledFirst.status, "approval_stalled");
  assert.equal(stalledFirst.paid, 0n);
  assert.deepEqual(stalledFirst.hashes, []);

  const economy = new OperatingEconomy(operatingSettings({
    "scenario.operating_citizens": 1, "scenario.citizen_arrival_rate": 0,
    "scenario.operating_capital_usd": 1000, "scenario.operating_conversion_route": "routed",
    "scenario.operating_convert_pct": 50,
  }, {}), 0);
  await economy.setup(world, artifact);
  await economy.reserve(world, economy.citizen, 10n * RAW);
  const frame = await economy.frame(world, 0);
  const [trade] = frame.conversion_trades;
  assert.equal(frame.conversion_route, "routed");
  assert.equal(frame.route_buy_filled_orders, "1");
  assert.equal(frame.buy_quoted_usdc, trade.paid);
  assert.equal(frame.buy_received_buck, trade.received);
  assert.equal(frame.bought_usdc, trade.paid);
  assert.equal(trade.wallet, "operating:citizens");
  assert.equal(trade.status, "filled");
  assert.equal(trade.hashes.length, 2);
  assert.ok(trade.candidates.every((candidate) => BigInt(candidate.input) <= BigInt(trade.direct_input)));
});
