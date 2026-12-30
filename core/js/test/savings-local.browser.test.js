// The Savings tab with its world in the tab (doc/review/bucknet-economy-implementation.org, "The
// savings world in the tab"): the STATIC page (no sim server: sim-server.json says null) opens the
// Savings tab and builds the savings world in a Web Worker on webevm. The tests save and redeem
// from the featured household's account, check the household statements and settings, and exercise
// pause, step and price controls. The page is served from build output on an ephemeral port.
//
//   make nix-sandbox-build && cd core/js && node --test test/savings-local.browser.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultsStamp, growthSettings } from "../sandbox/src/savings/community.js";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";

let chromium = null;
try { ({ chromium } = await import("playwright-core")); } catch { /* not installed */ }
const DIST = fileURLToPath(new URL("../sandbox/dist/", import.meta.url));
const skip = !existsSync(join(DIST, "savings-world.js")) ? "build the sandbox first (make nix-sandbox-build)"
  : !process.env.PLAYWRIGHT_BROWSERS_PATH || !chromium ? "no browser (run inside the flake's shell)" : false;

const WORLD_MS = 180_000;
const DAY_MS = 60_000;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
                ".wasm": "application/wasm", ".txt": "text/plain" };

function serve() {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^\/+/, "");
    const file = join(DIST, path || "index.html");
    if (!file.startsWith(DIST) || !existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function openSettings(page) {
  await page.getByText("World settings", { exact: true }).click();
  await page.getByText("More opening conditions", { exact: true }).click();
}

for (const mode of ["true", "core", "timed", "timed365"]) {
  test(`world settings start a local worker with basket treatment ${mode}`, { skip, timeout: 360_000 }, async (t) => {
    const server = await serve();
    t.after(() => server.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
    await openSettings(page);
    const openingK = page.getByLabel("Starting K", { exact: true });
    assert.equal(await openingK.inputValue(), "0.5");
    await openingK.fill("0.55");
    const treatment = page.getByLabel("Basket treatment", { exact: true });
    assert.equal(await treatment.inputValue(), "false");
    await treatment.selectOption(mode);
    await page.getByLabel("ticks per day", { exact: true }).selectOption("1");
    await page.getByLabel("Opening community", { exact: true }).selectOption("");
    await page.getByLabel("Operating demand", { exact: true }).selectOption("legacy");
    for (const role of ["debtors", "savers", "investors"]) {
      await page.getByLabel(`Opening ${role}`, { exact: true }).selectOption("0");
    }
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "New world", exact: true }).click();
    await page.waitForFunction(() => globalThis.savings?.info?.local && globalThis.savings.rows.length >= 2,
      null, { timeout: WORLD_MS });
    assert.equal(await treatment.inputValue(), mode);
    if (mode.startsWith("timed")) {
      assert.equal(await page.evaluate(() => globalThis.savings.info.sleeve_warmup_days), mode === "timed365" ? 365 : 60);
    }

    const abi = parseAbi(["function protectedCoreVault() view returns (address)", "function lendingSleeve() view returns (address)", "function observed() view returns (uint64)",
      "function buckK() view returns (address)", "function buckK0() view returns (uint256)"]);
    const call = async (to, functionName) => {
      const data = encodeFunctionData({ abi, functionName });
      const result = await page.evaluate(({ to, data }) => globalThis.savings.link.call("eth_call", [{ to, data }, "latest"]),
        { to, data });
      return decodeFunctionResult({ abi, functionName, data: result });
    };
    const basket = await page.evaluate(() => globalThis.savings.info.basket);
    const sleeve = await call(basket, "lendingSleeve");
    if (mode === "core") assert.equal(BigInt(sleeve), 0n);
    else assert.ok(await call(sleeve, "observed") >= 2n);
    if (mode !== "true") {
      assert.ok(BigInt(await call(basket, "protectedCoreVault")) > 0n);
      assert.equal(await page.evaluate(() => globalThis.savings.info.protected_core), true);
      const table = page.getByRole("table", { name: "Protected commodity units" });
      await table.waitFor({ state: "visible", timeout: DAY_MS });
      assert.equal(await table.locator("tbody tr").count(), 5);
      const core = await page.evaluate(() => globalThis.savings.rows.at(-1).protectedCore);
      assert.ok(BigInt(core.targetRaw) > 0n);
      assert.ok(core.tokens.every((t) => BigInt(t.physical_units) >= BigInt(t.required_units)));
    }
    const buck = await page.evaluate(() => globalThis.savings.info.buck);
    assert.equal(await call(await call(buck, "buckK"), "buckK0"), 550_000_000_000_000_000n);
    assert.deepEqual(errors, []);
  });
}

test("steering changes the running world, marks the charts and reaches the diagnostics", { skip, timeout: 240_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  const card = page.getByRole("region", { name: "Steer the economy", exact: true });
  await card.waitFor({ timeout: WORLD_MS });
  const wealth = card.getByLabel("Wealth held in BUCKs"), key = "scenario.operating_portfolio_pct";
  assert.equal(await wealth.inputValue(), "10");
  await page.waitForFunction(() => globalThis.savings.rows.length >= 3, null, { timeout: DAY_MS });
  await wealth.fill("30");
  await page.waitForFunction((name) => globalThis.savings.rows.at(-1).liveSettings[name] === 30, key, { timeout: DAY_MS });
  const seen = await page.evaluate((name) => {
    const { rows } = globalThis.savings, change = rows.flatMap((row) => row.liveChanges ?? [])[0];
    const target = (row) => Number(row.operatingEconomy.portfolio_target_buck);
    return { change, name, before: target(rows[change.day - 1]), after: target(rows[change.day]), first: rows[0].day };
  }, key);
  assert.equal(seen.first, 0);
  assert.equal(seen.change.from, 10);
  assert.equal(seen.change.to, 30);
  assert.ok(seen.after > 2.5 * seen.before);
  assert.equal(await wealth.inputValue(), "30");
  assert.match(await card.locator(".steer-readout").textContent(), /BUCKs issued by owners[\d.]+M on [\d.]+M of property/);
  assert.doesNotMatch(await card.textContent(), /object|undefined|NaN/);
  await card.getByText("Changes so far", { exact: true }).click();
  await card.getByText(`Day ${seen.change.day}: Wealth held in BUCKs, 10% to 30%`, { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#panel-savings .event-line").length >= 2, null, { timeout: DAY_MS });
  for (const name of ["BUCK supply", "BuckBasket LP receipts"]) {
    assert.ok(await page.getByRole("region", { name, exact: true }).isVisible(), name);
  }
  await card.getByRole("button", { name: "Return to opening values" }).click();
  await page.waitForFunction((name) => globalThis.savings.rows.at(-1).liveSettings[name] === 10, key, { timeout: DAY_MS });
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download diagnostics" }).click();
  const report = JSON.parse(readFileSync(await (await download).path(), "utf8"));
  assert.deepEqual(report.daily.flatMap((day) => day.liveChanges).map(({ from, to }) => [from, to]), [[10, 30], [30, 10]]);
  await page.setViewportSize({ width: 390, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.STEER_SHOT) {
    await page.setViewportSize({ width: 1400, height: 1500 });
    await page.screenshot({ path: process.env.STEER_SHOT });
  }
  assert.deepEqual(errors, []);
});

test("opening depositor plan steps once, cancels and exports the confirmed withdrawal", { skip, timeout: 240_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // The default economy withdraws this deposit on its own from day 5.
  await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
  await page.addInitScript((sets) => localStorage.setItem("sandbox:savings:sets", JSON.stringify(sets)),
    { ...growthSettings, "scenario.bootstrap_exit_days": 0, "scenario.liquidity_wage_days": 0 });
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  const card = page.getByRole("region", { name: "Opening depositor", exact: true });
  await card.waitFor({ timeout: WORLD_MS });
  await page.click("#panel-savings button:text-is('Pause')");
  await page.waitForFunction(() => /paused at day/.test(document.querySelector("#panel-savings .card-head .chip").textContent),
    null, { timeout: DAY_MS });
  await card.getByText("5 receipt positions").click();
  assert.equal(await card.locator("li").count(), 5);
  await card.getByLabel("Opening action").selectOption("withdraw");
  await card.locator("[data-key=opening-amount]").fill("1,2");
  await card.getByRole("button", { name: "Queue next day" }).click();
  await card.getByText(/Enter a positive amount/).waitFor();
  await card.locator("[data-key=opening-amount]").fill("1,000.25");
  await card.getByLabel("Plan days").fill("3");
  await card.getByRole("button", { name: "Queue next day" }).click();
  await card.getByText(/1,000.250000 shares per day .* 3 days/).waitFor();
  await page.click("#panel-savings button:text-is('1 day')");
  await card.getByText(/Last attempt .*Withdrawn/).waitFor({ timeout: DAY_MS });
  await card.getByText(/1,000.250000 shares per day .* 2 days/).waitFor();
  await card.getByRole("button", { name: "Cancel plan" }).click();
  await card.getByText("No plan queued").waitFor();
  assert.ok(await card.locator("li").first().isVisible());
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download diagnostics" }).click();
  const report = JSON.parse(readFileSync(await (await download).path(), "utf8"));
  const row = report.daily.at(-1);
  assert.equal(row.openingDepositor.last.paid, "1000250000");
  assert.equal(row.openingDepositor.cashBuck, row.supplyBreakdown.holders.opening_depositor);
  assert.equal(row.openingDepositor.shares, row.basketOwnership.shares.deployer);
  assert.deepEqual(errors, []);
});

test("fresh local worlds use the established opening and conversion controls clear in legacy mode", { skip, timeout: 360_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  await openSettings(page);
  const field = (name) => page.getByLabel(name, { exact: true });
  const demand = field("Operating demand"), balanceSheet = field("Model USDC conversion balance sheets");
  const matureOpening = field("Fund mature operating balances at opening");
  const capital = field("Opening operating capital (USD)");
  assert.equal(await demand.inputValue(), "income");
  assert.equal(await field("Opening community").inputValue(), "mature");
  assert.equal(await field("Opening citizens per investor or debtor").inputValue(), "1000");
  for (const [label, value] of [["New citizens per year", "8000"], ["New debtors / year", "0"], ["New savers / year", "0"],
    ["New investors / year", "0"], ["Starting K", "0.5"], ["Refinancing owner groups (0 = off)", "4"]]) {
    assert.equal(await field(label).inputValue(), value, label);
  }
  assert.equal(await balanceSheet.isChecked(), true);
  assert.equal(await matureOpening.isChecked(), true);
  assert.ok(await page.getByText(/The opening also targets \$500\.00 per citizen for the full BUCK portfolio/).isVisible());
  await page.waitForFunction(() => globalThis.savings?.rows[0]?.operatingEconomy?.mature_opening,
    null, { timeout: WORLD_MS });
  const fresh = await page.evaluate(() => globalThis.savings.rows[0].operatingEconomy);
  assert.equal(fresh.initial_citizens, 16000);
  assert.equal(fresh.adoption_bp, 1000);
  const initialSettlement = fresh.mature_opening;
  assert.equal(initialSettlement.reserve_shortfall_buck, "0");
  assert.equal(initialSettlement.portfolio_shortfall_buck, "0");
  assert.equal(initialSettlement.received_buck, "19598904109372");
  assert.equal(initialSettlement.paid_usdc, initialSettlement.received_buck);
  const supply = page.getByRole("region", { name: "BUCK supply", exact: true });
  await supply.getByText("Opening owner", { exact: true }).waitFor();
  assert.equal(await supply.getByRole("button", { name: "Issuers" }).getAttribute("aria-pressed"), "true");
  await supply.getByRole("button", { name: "Month" }).click();
  await supply.getByText(/No comparison available for 30 days/).waitFor();
  await supply.getByRole("button", { name: "Holders" }).click();
  await supply.getByRole("button", { name: "Citizens" }).click();
  assert.match(await supply.locator(".supply-total").textContent(), /Citizens/);
  assert.ok(await supply.locator("path[data-group=pools_token_buck]").isVisible());
  await supply.getByRole("button", { name: "Week" }).click();
  await supply.getByRole("button", { name: "Day" }).click();
  await supply.getByRole("button", { name: "Issuers" }).click();
  const owners = page.getByRole("region", { name: "BuckBasket LP receipts", exact: true });
  await owners.getByRole("button", { name: "Opening depositor" }).click();
  assert.match(await owners.locator(".supply-total").textContent(), /Opening depositor .* shares .* BUCK/);
  assert.match(await owners.locator("tr[data-group=deployer]").textContent(), /5 receipts/);
  await owners.getByRole("button", { name: "Exclude seed" }).click();
  assert.equal(await owners.locator("tr[data-group=deployer]").count(), 0);
  await owners.getByRole("button", { name: "All owners" }).click();
  await owners.getByRole("button", { name: "Month" }).click();
  await owners.getByText(/No comparison available for 30 days/).waitFor();
  assert.equal(await supply.getByRole("button", { name: "Day" }).getAttribute("aria-pressed"), "true");
  assert.equal(fresh.daily_flows.opening_usdc, "0");
  assert.equal(fresh.property_owner, undefined);
  assert.equal(await field("Opening proceeds for debt retirement (%)").inputValue(), "0");
  assert.ok(BigInt(fresh.bought_usdc) < BigInt(initialSettlement.paid_usdc));
  await demand.selectOption("legacy");
  await field("Opening community").selectOption("");
  assert.equal(await balanceSheet.isVisible(), false);
  await demand.selectOption("income");
  assert.equal(await balanceSheet.isChecked(), false);
  await balanceSheet.check();
  assert.equal(await matureOpening.isChecked(), false);
  await matureOpening.check();
  await balanceSheet.uncheck();
  assert.equal(await matureOpening.isVisible(), false);
  await balanceSheet.check();
  assert.equal(await matureOpening.isChecked(), false);
  await matureOpening.check();
  assert.equal(await capital.isDisabled(), true);
  assert.equal(await field("Opening commercial borrowers").isVisible(), false);
  await field("Opening community").selectOption("mature");
  assert.equal(await field("Opening wealth per citizen (USDC)").inputValue(), "5000");
  assert.equal(await field("Opening cash available to convert (%)").inputValue(), "50");
  assert.equal(await field("USDC payroll reserve (days)").inputValue(), "1");
  assert.equal(await field("BUCK portfolio target (%)").inputValue(), "10");
  assert.equal(await field("Portfolio conversion ramp (days)").inputValue(), "30");
  const openingDeposit = field("Opening basket deposit (BUCK)");
  assert.equal(await openingDeposit.inputValue(), "5000000");
  const treatment = field("Basket treatment"), original = await treatment.inputValue();
  await treatment.selectOption("core");
  assert.equal(await openingDeposit.isVisible(), false);
  await treatment.selectOption(original);
  await field("Refinancing owner groups (0 = off)").fill("0");
  await field("Withdraw opening funders over days (0 = never)").fill("0");
  await field("Opening commercial borrowers").fill("3");
  await field("Opening proceeds for debt retirement (%)").fill("10");
  await field("Opening citizens override").fill("40");
  await field("Stop portfolio conversion after day").fill("2");
  await field("Stop citizen arrivals after day").fill("0");
  await field("Stop detailed household arrivals after day").fill("0");
  await field("Conversion route").selectOption("best");
  await field("ticks per day").selectOption("1");
  const newWorld = async () => {
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "New world", exact: true }).click();
  };
  await newWorld();
  await page.waitForFunction(() => globalThis.savings?.rows[1]?.operatingEconomy?.payroll_due_usdc != null,
    null, { timeout: WORLD_MS });
  const { opening, frame, sets } = await page.evaluate(() => ({
    opening: globalThis.savings.rows[0].operatingEconomy.mature_opening,
    frame: globalThis.savings.rows[1].operatingEconomy,
    sets: globalThis.savings.sets,
  }));
  const expected = {
    "scenario.operating_yield_homes_pct": 3, "scenario.operating_owner_reserve_pct": 10,
    "scenario.operating_payroll_buffer_days": 1, "scenario.operating_wealth_usd": 5000, "scenario.operating_convert_pct": 50,
    "scenario.operating_portfolio_pct": 10, "scenario.operating_portfolio_days": 30,
    "scenario.operating_usdc_flows": true, "scenario.senior_liens": true, "scenario.operating_trade_diagnostics": true,
    "scenario.operating_citizens": 40, "scenario.business_borrowers": 3, "scenario.operating_conversion_days": 2,
    "scenario.operating_arrival_days": 0, "agents.HouseholdPopulationAgent.arrival_days": 0,
    "scenario.operating_conversion_route": "best", "scenario.operating_mature_opening": true,
  };
  for (const [key, value] of Object.entries(expected)) assert.equal(sets[key], value, key);
  assert.equal(sets["scenario.operating_capital_usd"], undefined);
  assert.equal(frame.opening_usdc, "200000000000");
  assert.equal(frame.citizens, 40);
  assert.ok(BigInt(frame.payroll_usdc) > 0n);
  assert.equal(BigInt(frame.payroll_buffer_usdc), BigInt(frame.daily_flows.payroll_due_usdc));
  assert.ok(BigInt(frame.household_sales_usdc) > 0n);
  assert.equal(BigInt(frame.payroll_due_usdc), BigInt(frame.payroll_usdc) + BigInt(frame.payroll_arrears_usdc));
  assert.ok(BigInt(opening.received_buck) > 0n);
  assert.equal(opening.paid_usdc, opening.received_buck);
  assert.equal(frame.property_owner.initial_reserve_usdc, String(BigInt(opening.paid_usdc) / 10n));
  const operating = page.getByRole("region", { name: "Citizen and business economy" });
  const openingSettlement = operating.getByRole("region", { name: "Mature opening settlement" });
  assert.ok(await operating.getByText("Established opening.", { exact: true }).isVisible());
  const paid = openingSettlement.getByText("Paid to asset owners", { exact: true }).locator("xpath=following-sibling::dd[1]");
  const expectedPaid = (Number(opening.paid_usdc) / 1e6).toLocaleString("en-US",
    { minimumFractionDigits: 6, maximumFractionDigits: 6 });
  assert.equal(await paid.textContent(), `${expectedPaid} USDC`);
  for (const label of ["Opening reserve shortfall", "Opening portfolio shortfall", "Opening BUCK debt", "Funding advanced"]) {
    assert.ok(await openingSettlement.getByText(label, { exact: true }).isVisible(), label);
  }
  for (const label of ["Citizen checking", "Citizen emergency savings", "Protected cash", "Overdue USDC wages", "Detailed household purchases"]) {
    assert.ok(await operating.getByText(label, { exact: true }).filter({ visible: true }).isVisible(), label);
  }
  await operating.getByText("Operating trade diagnostics", { exact: true }).click();
  assert.ok(await operating.getByRole("table", { name: "Operating conversion orders" }).isVisible());
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download diagnostics" }).click();
  const report = JSON.parse(readFileSync(await (await download).path(), "utf8"));
  assert.equal(report.settings["scenario.operating_mature_opening"], true);
  assert.equal(report.daily[0].operating.mature_opening.paid_usdc, opening.paid_usdc);
  assert.equal(report.daily[1].operating.property_owner.principal_buck, frame.property_owner.principal_buck);
  assert.equal(report.settings["scenario.basket_opening_buck"], 5_000_000);
  assert.equal(report.metadata.basket_opening_buck, 5_000_000);
  assert.ok(BigInt(report.daily[0].basketOwnership.shares.deployer) < 5_000_000_000_000n);
  assert.equal(report.daily[1].basketOwnership.receipts.deployer, 5);
  assert.equal(report.daily[1].supplyBreakdown.issuers.opening_property, frame.property_owner.principal_buck);
  assert.equal(report.daily[1].supplyBreakdown.holders.businesses, frame.business_buck);

  await demand.selectOption("legacy");
  assert.equal(await balanceSheet.isVisible(), false);
  assert.equal(await matureOpening.isChecked(), false);
  assert.equal(await capital.isEnabled(), true);
  await field("New debtors / year").selectOption("2");
  await newWorld();
  const legacy = await page.evaluate(() => globalThis.savings.sets);
  for (const key of Object.keys(expected)) assert.equal(legacy[key], undefined, key);
  assert.equal(await page.getByText(/This world has no property owners/).isVisible(), true);
  await field("Starting K").fill("0.55");
  await page.getByRole("button", { name: "Use the default economy's settings" }).click();
  assert.equal(await field("Refinancing owner groups (0 = off)").inputValue(), "4");
  assert.equal(await field("Starting K").inputValue(), "0.55");
  assert.equal(await field("Opening citizens override").inputValue(), "");
  assert.equal(await matureOpening.isChecked(), true);
  assert.deepEqual(await page.evaluate(() => globalThis.savings.sets), legacy);
  await page.waitForFunction(() => globalThis.savings?.info?.local, null, { timeout: WORLD_MS });
  assert.equal(await field("New debtors / year").inputValue(), "0");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Start again with owners" }).click();
  await page.waitForFunction(() => globalThis.savings?.sets["scenario.owner_cohorts"] === 4 && globalThis.savings.info?.local, null, { timeout: WORLD_MS });
  assert.equal(await page.evaluate(() => globalThis.savings.sets["deploy.k0"]), legacy["deploy.k0"]);
  assert.equal(await page.getByText(/This world has no property owners/).isVisible(), false);
  assert.deepEqual(errors, []);
});

test("settings older than the default economy are offered and not reused", { skip, timeout: 360_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.getItem("sandbox:savings:sets")
    ?? localStorage.setItem("sandbox:savings:sets", JSON.stringify({ "scenario.community": "mature", "deploy.k0": .4 })));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  await page.waitForFunction(() => globalThis.savings?.sets["scenario.owner_cohorts"] === 4, null, { timeout: WORLD_MS });
  const notice = page.getByText(/The default economy has changed/);
  assert.equal(await notice.isVisible(), true);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Use my saved settings" }).click();
  await page.waitForFunction(() => globalThis.savings?.sets["deploy.k0"] === .4, null, { timeout: WORLD_MS });
  assert.equal(await notice.isVisible(), false);
  assert.equal(await page.getByText(/This world has no property owners/).isVisible(), true);
  // The pane adds up what the basket holds once a day has closed.
  await page.getByRole("table", { name: "Basket holdings" }).waitFor({ timeout: WORLD_MS });
  assert.equal(await page.getByRole("table", { name: "Basket holdings" }).locator("tbody tr").count(), 5);
  assert.ok(await page.getByText("Accumulation sleeve (off)", { exact: true }).isVisible());
});

test("saved USDC conversion runs without mature opening show filled and requested trade input", { skip, timeout: 360_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
  await page.addInitScript(() => localStorage.setItem("sandbox:savings:sets", JSON.stringify({
    "scenario.ticks_per_day": 1,
    "scenario.operating_citizens": 40,
    "scenario.citizen_arrival_rate": 0,
    "scenario.operating_income_usd": 37500,
    "scenario.operating_adoption_start_pct": 10,
    "scenario.operating_wealth_usd": 5000,
    "scenario.operating_convert_pct": 25,
    "scenario.operating_usdc_flows": true,
    "scenario.operating_trade_diagnostics": true,
  })));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  await page.waitForFunction(() => {
    const economy = globalThis.savings?.rows.at(-1)?.operatingEconomy;
    return globalThis.savings?.rows.length >= 2 && Number(economy?.buy_filled_usdc) > 0;
  }, null, { timeout: WORLD_MS });
  const operating = page.getByRole("region", { name: "Citizen and business economy" });
  const mode = operating.getByText("USDC conversion without an established opening.", { exact: true });
  assert.ok(await mode.isVisible());
  assert.ok(await operating.getByText("Fund mature operating balances at opening", { exact: true }).isVisible());
  assert.equal(await operating.getByRole("region", { name: "Mature opening settlement" }).isVisible(), false);
  await operating.getByText("Operating trade diagnostics", { exact: true }).click();
  const trades = operating.getByRole("table", { name: "Operating conversion orders" });
  assert.ok(await trades.isVisible());
  assert.deepEqual(await trades.getByRole("columnheader").allTextContents(), ["Trade input", "Buy BUCK (USDC)", "Sell BUCK (BUCK)"]);
  const { economy, rows } = await trades.evaluate((table) => ({
    economy: globalThis.savings.rows.at(-1).operatingEconomy,
    rows: Array.from(table.tBodies[0].rows, (row) => Array.from(row.cells, (cell) => cell.textContent)),
  }));
  const input = (buy, sell) => [buy, sell].map((value) => (Number(value) / 1e6).toLocaleString("en-US", {
    minimumFractionDigits: 6, maximumFractionDigits: 6,
  }));
  assert.deepEqual(rows.slice(0, 3), [
    ["Filled input today", ...input(economy.daily_flows.buy_filled_usdc, economy.daily_flows.sell_filled_buck)],
    ["Filled input to date", ...input(economy.buy_filled_usdc, economy.sell_filled_buck)],
    ["Requested input to date (includes retries)", ...input(economy.buy_intended_usdc, economy.sell_intended_buck)],
  ]);
  await trades.getByRole("rowheader", { name: "Unspent after execution", exact: true }).waitFor();

  // Draft settings do not change the running economy.
  await openSettings(page);
  await page.getByLabel("Fund mature operating balances at opening", { exact: true }).check();
  assert.ok(await mode.isVisible());
});

test("income and adoption controls drive funded operating wallets and the K chart", { skip, timeout: 360_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
  await page.addInitScript(() => localStorage.setItem("sandbox:savings:sets", "{}"));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  const field = (name) => page.getByLabel(name, { exact: true });
  const button = (name) => page.getByRole("button", { name, exact: true }).click();
  await openSettings(page);
  assert.equal(await field("Operating demand").inputValue(), "legacy");
  assert.equal(await field("Annual income per citizen (USD)").isVisible(), false);
  await field("Opening community").selectOption("mature");
  await field("ticks per day").selectOption("1");
  await field("Operating demand").selectOption("income");
  const policy = async () => Promise.all(["Starting adoption (%)", "Ending adoption (%)", "Adoption ramp (days)"]
    .map(async (label) => Number(await field(label).inputValue())));
  await button("Slow adoption");
  assert.deepEqual(await policy(), [2, 10, 730]);
  assert.ok(await page.getByText(/from 122\.05 to 610\.27 BUCK in reserves per citizen/).isVisible());
  await button("Zero growth");
  assert.deepEqual(await policy(), [10, 10, 0]);
  for (const label of ["New debtors / year", "New savers / year", "New investors / year", "New citizens per year"]) {
    assert.equal(await field(label).inputValue(), "0");
  }
  await button("Rapid adoption");
  assert.deepEqual(await policy(), [2, 10, 90]);
  await field("Adoption ramp (days)").fill("2");
  await field("Outside customer budget (USD)").fill("3000");
  await field("Outside sales duration (days)").fill("2");
  page.once("dialog", (d) => d.accept());
  await button("New world");
  await page.waitForFunction(() => globalThis.savings?.rows[2]?.operatingEconomy?.adoption_bp === 1000,
    null, { timeout: WORLD_MS });
  const operating = page.getByRole("region", { name: "Citizen and business economy" });
  assert.ok(await operating.getByText("USDC conversion balance sheets are off.", { exact: true }).isVisible());
  const rows = await page.evaluate(() => globalThis.savings.rows.slice(0, 3).map((r) => r.operatingEconomy));
  assert.deepEqual(rows.map((r) => r.adoption_bp), [200, 600, 1000]);
  assert.deepEqual(rows.map((r) => r.daily_flows.external_sales_usdc), ["1500000000", "1500000000", "0"]);
  assert.deepEqual(rows.map((r) => r.external_remaining_usdc), ["1500000000", "0", "0"]);
  for (const r of rows) {
    assert.equal(BigInt(r.banked_usdc) + BigInt(r.bought_usdc) - BigInt(r.sold_usdc),
      BigInt(r.opening_usdc) + BigInt(r.external_sales_usdc));
    assert.equal(r.business_cohorts.reduce((sum, firm) => sum + BigInt(firm.external_sales_usdc), 0n),
      BigInt(r.external_sales_usdc));
  }
  assert.deepEqual(rows.map((r) => r.citizens), [160, 160, 160]);
  assert.deepEqual(rows.map((r) => r.annual_payroll_buck), ["120000000000", "360000000000", "600000000000"]);
  assert.equal(rows[2].opening_usdc, "1000000000000");
  assert.ok(BigInt(rows[2].liquid_operating_buck) > 0n);
  assert.ok(BigInt(rows[2].liquid_target_buck) > BigInt(rows[0].liquid_target_buck));
  for (const title of ["BUCK adoption and K", "Operating wallets (BUCK)"]) {
    const chart = page.locator("figure").filter({ hasText: title });
    await chart.locator("path.line").nth(1).waitFor({ state: "attached" });
  }
  const downloading = page.waitForEvent("download");
  await button("Download diagnostics");
  const report = JSON.parse(readFileSync(await (await downloading).path(), "utf8"));
  assert.equal(report.settings["scenario.operating_adoption_days"], 2);
  assert.equal(report.daily[1].operating.adoption_bp, 600);
  assert.equal(report.daily[1].operating.external_sales_usdc, "3000000000");
  assert.equal(report.daily[2].operating.daily_flows.external_sales_usdc, "0");
  for (const { supply, markets, operating } of report.daily.slice(0, 3)) {
    assert.equal(BigInt(markets.pooled_net_buck) + BigInt(markets.outside_pools_buck),
      BigInt(Math.round(supply * 1e6)));
    assert.ok(BigInt(markets.outside_pools_buck) >= BigInt(operating.liquid_operating_buck));
    assert.equal(BigInt(operating.supplier_accrual_buck),
      BigInt(operating.supplier_buck) + BigInt(operating.supplier_arrears_buck));
  }
  assert.equal(report.daily[2].operating.liquid_target_buck, rows[2].liquid_target_buck);
  assert.deepEqual(errors, []);
});

test("settings fund a local citizen and business economy", { skip, timeout: 360_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
  await page.addInitScript(() => localStorage.setItem("sandbox:savings:sets", "{}"));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
  await openSettings(page);
  const citizens = page.getByLabel("Opening citizens per investor or debtor", { exact: true });
  assert.equal(await citizens.inputValue(), "10");
  const arrivals = page.getByLabel("New citizens per year", { exact: true });
  assert.equal(await arrivals.inputValue(), "");
  assert.equal(await arrivals.getAttribute("placeholder"), "80");
  await page.getByLabel("New debtors / year", { exact: true }).selectOption("12");
  assert.equal(await arrivals.getAttribute("placeholder"), "180");
  await page.getByRole("button", { name: "Use 1,000 per investor or debtor" }).click();
  assert.equal(await citizens.inputValue(), "1000");
  assert.equal(await arrivals.getAttribute("placeholder"), "18000");
  await arrivals.fill("365.25");
  await page.getByLabel("Opening operating capital (USD)", { exact: true }).fill("450000");
  await page.getByLabel("ticks per day", { exact: true }).selectOption("1");
  for (const role of ["debtors", "savers", "investors"]) {
    await page.getByLabel(`Opening ${role}`, { exact: true }).selectOption("0");
  }
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "New world", exact: true }).click();
  await page.waitForFunction(() => {
    const economy = globalThis.savings?.rows.at(-1)?.operatingEconomy;
    return economy?.arrived_citizens >= 1 && Number(economy.bought_usdc) > 0;
  }, null, { timeout: WORLD_MS });
  const economy = page.getByRole("region", { name: "Citizen and business economy" });
  await economy.getByText(/1,[\d,]+ citizens and [\d,]+ businesses represented by shared wallets/).waitFor();
  await economy.getByText("Citizens added", { exact: true }).waitFor();
  await economy.getByText("Citizen short-term spending", { exact: true }).waitFor();
  await economy.getByText("Citizen mid-term savings target", { exact: true }).waitFor();
  await economy.getByText("USDC spent buying BUCK").waitFor();
  await economy.getByText("Payroll", { exact: true }).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const rows = await economy.locator("dd:visible").evaluateAll((cells) => cells.map((cell) => {
      const value = cell.querySelector(".num"), unit = cell.querySelector(".unit");
      return { value: value.textContent, unit: unit.textContent,
        right: value.getBoundingClientRect().right, left: unit.getBoundingClientRect().left,
        alignment: getComputedStyle(unit).textAlign };
    }));
    assert.ok(rows.some((r) => r.value === "450,000.000000" && r.unit === "USDC"));
    assert.ok(rows.some((r) => r.unit === "BUCK"));
    for (const row of rows) {
      assert.match(row.value, /^(?:–|-?[\d,]+\.\d{6})$/);
      assert.equal(row.alignment, "left");
      assert.ok(row.left > row.right);
      assert.ok(Math.abs(row.right - rows[0].right) < 1 && Math.abs(row.left - rows[0].left) < 1);
    }
  }
  await economy.getByText("Business groups", { exact: true }).click();
  await economy.getByRole("rowheader", { name: "Small businesses" }).waitFor();
  const frame = await page.evaluate(() => globalThis.savings.rows.at(-1).operatingEconomy);
  assert.equal(frame.initial_citizens, 1000);
  assert.equal(frame.opening_usdc, "450000000000");
  assert.ok(Number(frame.entrant_usdc) > 0);
  assert.deepEqual(errors, []);
});

test("configure a household and inspect it or another agent in Savings", { skip, timeout: 360_000 }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
  await page.addInitScript(() => localStorage.setItem("sandbox:savings:sets", JSON.stringify({
    "scenario.ticks_per_day": 1,
    "agents.HouseholdPopulationAgent.initial_debtors": 2,
    "agents.HouseholdPopulationAgent.initial_savers": 0,
    "agents.HouseholdPopulationAgent.initial_investors": 0,
  })));
  await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings`);
  const financeCard = page.locator("#household-finances");
  await financeCard.getByRole("heading", { name: "Custom household", exact: true }).waitFor({ timeout: WORLD_MS });
  await page.getByRole("heading", { name: "Your savings wallet", exact: true }).waitFor();
  await page.getByText(/Use the selected opening household’s USD cash/).waitFor();
  await page.waitForFunction(() => globalThis.savings.holdings?.owner, null, { timeout: WORLD_MS });
  assert.equal(await page.evaluate(() => globalThis.savings.books.selected.profile.mortgage), "600000000000");
  const original = await page.evaluate(() => [globalThis.savings.sid, globalThis.savings.holdings.owner]);
  assert.equal(await page.getByLabel("token to save in").isVisible(), false);
  await page.getByRole("button", { name: "Set up a custom household" }).click({ timeout: WORLD_MS });
  assert.equal(await page.getByLabel("Additional simulated household").inputValue(), "custom");
  assert.deepEqual(await page.evaluate(() => [globalThis.savings.sid, globalThis.savings.holdings.owner]), original);
  await page.getByLabel("Property value (USD)").fill("900000");
  await page.getByLabel("Opening mortgage (USD)").fill("450000");
  await page.getByLabel("Mortgage APR (%)").fill("4.5");
  await page.getByLabel("Annual income (USD)").fill("180000");
  await page.getByLabel("Opening household cash (USD)").fill("35000");
  await page.getByLabel("Living expenses (% of income)").fill("40");
  await page.getByLabel("Annual insurance (% of property)").fill("0.65");
  await page.getByLabel("ticks per day", { exact: true }).selectOption("1");
  await page.getByLabel("Opening debtors", { exact: true }).selectOption("2");
  await page.getByLabel("Opening savers", { exact: true }).selectOption("0");
  await page.getByLabel("Opening investors", { exact: true }).selectOption("0");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "New world", exact: true }).click();
  await financeCard.getByRole("heading", { name: "Custom household", exact: true }).waitFor({ timeout: WORLD_MS });
  await financeCard.getByText(/Custom household joins the population at the start of this world/).waitFor();
  await page.waitForFunction((sid) => globalThis.savings.sid !== sid && globalThis.savings.holdings?.owner,
    original[0], { timeout: WORLD_MS });
  const replacementWallet = await page.evaluate(() => globalThis.savings.holdings.owner);
  const project = financeCard.getByText("What if I improve my own property?", { exact: true });
  await project.click();
  const estimate = financeCard.locator("details").filter({ hasText: "What if I improve" });
  assert.equal(await estimate.locator("dd .num").last().textContent(), "7,125.000000");
  await estimate.getByLabel("Forgone net wages (USDC)").fill("0");
  await estimate.getByLabel("Insurer acceptance of increase (%)").fill("0");
  assert.equal(await estimate.locator("dd .num").last().textContent(), "0.000000");
  assert.equal(await estimate.locator("dd .num").nth(1).textContent(), "11,000.000000");
  await estimate.getByLabel("Cash before work (USDC)").fill("3000");
  await estimate.getByText(/Savings cannot fund the work/).waitFor();
  await estimate.getByRole("button", { name: "Copy selected household and market" }).click();
  await estimate.getByText(/Copied Custom household, day/).waitFor();
  assert.equal(await estimate.getByLabel("Forgone net wages (USDC)").inputValue(), "0");
  await project.click();
  assert.equal(await financeCard.getByRole("link", { name: "View financial statements" }).count(), 0);
  await financeCard.getByText("Financial statements", { exact: true }).click();
  await page.getByText("USD mortgage reconciliation", { exact: true }).waitFor();
  assert.equal(await financeCard.evaluate((card) => card.nextElementSibling.querySelector("h3").textContent),
    "The basket: its credit, and what its wheel did");
  const population = page.getByRole("region", { name: "Households: refinancing and investing" });
  assert.equal(await population.locator("figure").count(), 4);
  const populationBox = await population.boundingBox(), financeBox = await financeCard.boundingBox();
  assert.ok(populationBox.x + populationBox.width <= financeBox.x && populationBox.y === financeBox.y,
    "the population charts start beside the selected household");
  const statementCard = financeCard.locator("#household-statements");
  assert.ok(await statementCard.locator(".financial-statement-table").evaluateAll(
    (tables) => tables.length === 4 && tables.every((table) => table.scrollWidth <= table.clientWidth)),
  "all statement columns fit on desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok((await population.boundingBox()).y < (await financeCard.boundingBox()).y,
    "the population charts precede the selected household on mobile");
  const balanceSheet = statementCard.getByRole("region", { name: "Balance sheet" });
  const reading = await balanceSheet.evaluate((table) => {
    table.scrollLeft = 45;
    table.dataset.scrollCheck = "original";
    return { left: table.scrollLeft, day: globalThis.savings.books.day };
  });
  assert.equal(reading.left, 45);
  await page.waitForFunction((day) => globalThis.savings.books.day > day, reading.day, { timeout: DAY_MS });
  assert.deepEqual(await balanceSheet.evaluate((table) => [table.scrollLeft, table.dataset.scrollCheck]), [45, "original"]);
  await page.setViewportSize({ width: 1280, height: 850 });
  const profile = await page.evaluate(() => globalThis.savings.books.selected.profile);
  assert.equal(profile.mortgage, "450000000000");
  assert.equal(profile.income, "180000000000");
  const book = await page.evaluate(() => globalThis.savings.books.selected.statement.buck);
  assert.equal(book.opening_cash, "35000000000");
  assert.equal(book.closing, "0");
  assert.equal(book.penalty, "0");
  const charts = ["Debt remaining (USD)", "Net worth including property (USD)"]
    .map((title) => financeCard.locator("figure", { hasText: title }));
  for (const chart of charts) assert.ok(await chart.locator("path.line").count() >= 2);
  const paths = () => Promise.all(charts.map((chart) => chart.locator("path.line").first().getAttribute("d")));
  const initialPaths = await paths();
  const picker = financeCard.getByLabel("household finances");
  await picker.selectOption("0/debtor/0");
  await financeCard.getByRole("heading", { name: "0/debtor/0", exact: true }).waitFor({ timeout: DAY_MS });
  assert.equal(await picker.inputValue(), "0/debtor/0");
  assert.equal(await page.evaluate(() => globalThis.savings.holdings.owner), replacementWallet);
  assert.notEqual(await page.evaluate(() => globalThis.savings.books.selected.statement.buck.opening_cash), book.opening_cash);
  assert.notDeepEqual(await paths(), initialPaths);
  await picker.selectOption("0/debtor/featured");
  await financeCard.getByRole("heading", { name: "Custom household", exact: true }).waitFor({ timeout: DAY_MS });

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await page.waitForFunction(() => globalThis.savings.status?.paused, null, { timeout: DAY_MS });
  const dayBeforeSave = await page.evaluate(() => globalThis.savings.rows.at(-1).day);
  const cash = await page.evaluate(() => globalThis.savings.link.call("sim_household_wallet").then((w) => w.cash));
  await page.getByLabel("dollars to save").fill("1000");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const manual = page.locator("#panel-savings li.receipt").first();
  await manual.getByText("Open basis", { exact: true }).waitFor({ timeout: DAY_MS });
  const saved = await page.evaluate(() => globalThis.savings.holdings);
  assert.equal(saved.owner, replacementWallet);
  assert.equal(BigInt(cash) - BigInt(saved.cash), 1_000_000_000n);
  assert.equal(await page.getByLabel("household basket position").inputValue(), "0/debtor/featured");
  const walletBalances = page.locator("#panel-savings dl.wallet");
  const positions = page.getByRole("heading", { name: "Simulated household basket positions" }).locator("..");
  const amounts = (where, label) => where.getByText(label, { exact: true })
    .locator("xpath=following-sibling::dd[1]").locator(".money")
    .evaluateAll((rows) => rows.map((row) => ({
      value: row.querySelector(".num").textContent, unit: row.querySelector(".unit").textContent,
    })));
  const bookUsd = (label) => balanceSheet.getByRole("rowheader", { name: label, exact: true })
    .locator("xpath=following-sibling::td[1]").innerText();
  const usdCents = (value) => Number(value.replaceAll(",", "")).toLocaleString("en-US", {
    style: "currency", currency: "USD",
  });
  async function assertMarksMatch() {
    const block = await page.evaluate(() => globalThis.savings.holdings.block);
    await page.getByText(new RegExp(`account .*Block ${block}$`)).waitFor();
    await positions.getByText(`Block ${block}`, { exact: true }).waitFor();
    await financeCard.getByText(new RegExp(`^Block ${block} · BUCK cash`)).waitFor();
    const [buck, usd] = await amounts(walletBalances, "Basket holdings (all receipts)");
    assert.deepEqual(await amounts(positions, "Total basket share mark"), [buck]);
    assert.deepEqual(await amounts(positions, "Basket holdings on balance sheet"), [usd]);
    assert.equal(buck.unit, "BUCK");
    assert.equal(usd.unit, "USD");
    assert.equal(usdCents(usd.value), await bookUsd("Basket holdings"));
    const [, cashUsd] = await amounts(walletBalances, "Total household BUCK cash");
    assert.equal(cashUsd.unit, "USD");
    assert.equal(usdCents(cashUsd.value), await bookUsd("BUCK cash"));
  }
  async function assertAligned(lists) {
    for (const list of lists) {
      assert.ok(await list.evaluate((list) => {
        const card = list.closest(".card");
        return list.scrollWidth <= list.clientWidth && card.getBoundingClientRect().right <= innerWidth;
      }));
      const amounts = await list.locator(".money").evaluateAll((rows) => rows.map((row) => {
        const value = row.querySelector(".num"), unit = row.querySelector(".unit");
        return { value: value.textContent, right: value.getBoundingClientRect().right,
          left: unit.getBoundingClientRect().left, align: getComputedStyle(unit).textAlign };
      }));
      assert.ok(amounts.length >= 2);
      for (const row of amounts) {
        assert.match(row.value, /^(?:–|[+-]?[\d,]+\.\d{6})$/);
        assert.equal(row.align, "left");
        assert.ok(row.left > row.right);
        assert.ok(Math.abs(row.right - amounts[0].right) < 1 && Math.abs(row.left - amounts[0].left) < 1);
      }
    }
  }
  await assertMarksMatch();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await assertAligned([walletBalances, positions, manual]);
    const unitStart = (where) => where.locator(".unit").first().evaluate((unit) => unit.getBoundingClientRect().left);
    assert.ok(Math.abs(await unitStart(walletBalances) - await unitStart(positions)) < 1);
  }
  assert.equal(await page.evaluate(() => globalThis.savings.rows.at(-1).day), dayBeforeSave);
  await manual.getByRole("button", { name: "Redeem", exact: true }).click();
  await manual.getByText("Paid to wallet", { exact: true }).waitFor({ timeout: DAY_MS });
  await assertMarksMatch();
  await assertAligned([walletBalances, positions, manual]);
  assert.equal(await page.evaluate(() => globalThis.savings.rows.at(-1).day), dayBeforeSave);
  assert.deepEqual(errors, []);
});

test("mature community keeps grouped households, the featured wallet and farm books separate",
  { skip, timeout: 360_000 }, async (t) => {
    const server = await serve();
    t.after(() => server.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
    await page.addInitScript(() => localStorage.setItem("sandbox:savings:sets", "{}"));
    await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings&sim=local`);
    await openSettings(page);
    const chooser = page.getByLabel("Opening community", { exact: true });
    await chooser.selectOption("mature");
    assert.equal(await page.getByLabel("Opening debtors").isVisible(), false);
    await page.getByLabel("ticks per day", { exact: true }).selectOption("1");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "New world", exact: true }).click();
    const picker = page.locator("#household-finances").getByLabel("household finances");
    await picker.selectOption("0/debtor/named-families", { timeout: WORLD_MS });
    await page.getByText(/Totals for 3 households sharing one account/).waitFor();
    assert.equal(await page.evaluate(() => globalThis.savings.books.selected.profile.mortgage), "720000000000");
    await picker.selectOption("0/debtor/named-nearly-paid");
    await page.getByText(/Opening schedule of 24 payments/).waitFor();
    await picker.selectOption("0/debtor/named-moving");
    await page.getByText(/Scheduled sale on day 180/).waitFor();
    await page.getByText("BUCK debt at current mark", { exact: true }).waitFor();
    await page.getByText(/investor accounts held basket deposits/).waitFor();
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download diagnostics" }).click();
    const file = await downloading;
    assert.match(file.suggestedFilename(), /^buck-savings-day-\d+\.json$/);
    const report = JSON.parse(readFileSync(await file.path(), "utf8"));
    assert.equal(report.settings["scenario.community"], "mature");
    assert.equal(report.metadata.seed, 41404);
    assert.equal(report.metadata.genesis_timestamp, "1700000000");
    assert.equal(report.selectedHousehold.member, "0/debtor/named-moving");
    assert.ok(report.selectedHousehold.history.length > 0);
    assert.ok(BigInt(report.daily.at(-1).markets.pool_buck) > 0n);
    assert.ok(report.daily.at(-1).household.investor_wait_count >= 0);
    assert.ok(!JSON.stringify(report).includes(await page.evaluate(() => globalThis.savings.holdings.owner)));
    assert.equal(await page.evaluate(() => globalThis.savings.holdings.member), "0/debtor/featured");
    const economy = page.getByRole("region", { name: "Citizen and business economy" });
    await economy.getByText(/Opening operating capital averaged \$6,250\.00 per citizen/).waitFor();
    await economy.getByText("Business groups", { exact: true }).click();
    const firm = economy.getByLabel("Business account");
    assert.equal(await firm.inputValue(), "Example farm");
    await economy.getByText("Customer receipts", { exact: true }).waitFor();
    const op = await page.evaluate(() => globalThis.savings.rows.at(-1).operatingEconomy);
    assert.equal(op.initial_citizens, 160);
    assert.equal(op.opening_usdc, "1000000000000");
    assert.equal(op.business_cohorts[2].businesses, 1);
    assert.ok(BigInt(op.business_cohorts[2].spending_buck) > 0n);
    await firm.selectOption("Small businesses");
    assert.equal(await firm.inputValue(), "Small businesses");
    assert.deepEqual(errors, []);
  });

test("the Savings tab runs its world in the tab: watch, save, pause and step, shock, redeem",
  { skip, timeout: 900_000 }, async (t) => {
    const server = await serve();
    t.after(() => server.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    await page.addInitScript((stamp) => localStorage.setItem("sandbox:savings:defaults", stamp), defaultsStamp);
    await page.addInitScript(() => localStorage.setItem("sandbox:savings:sets", JSON.stringify({
      "scenario.prices": "sine", "scenario.price_noise_pct": "5",
    })));
    await page.goto(`http://127.0.0.1:${server.address().port}/?tab=savings`);

    const idle = () => page.waitForFunction(
      () => !document.getElementById("status").classList.contains("busy"), null, { timeout: DAY_MS });
    const status = () => page.textContent("#status");
    const day = () => page.evaluate(() => globalThis.savings?.rows.at(-1)?.day ?? -1);
    const nextDay = async () => {
      const d = await day();
      await page.waitForFunction((d0) => (globalThis.savings?.rows.at(-1)?.day ?? -1) > d0, d, { timeout: DAY_MS });
    };

    await page.waitForSelector("#tab-savings[aria-selected=true]", { timeout: 60_000 });
    assert.equal(await page.locator("#tab-wallets").count(), 1, "the static sandbox keeps its other tools");
    await page.waitForSelector("#panel-savings .kpis .stat", { timeout: WORLD_MS });
    await page.waitForFunction(() => globalThis.savings?.info?.local && globalThis.savings?.holdings, null,
      { timeout: WORLD_MS });
    assert.equal(await page.evaluate(() => globalThis.savings.priceMode), "history");
    assert.equal(await page.getByLabel("prices", { exact: true }).inputValue(), "history");
    assert.equal(await page.getByLabel("Price noise (%)", { exact: true }).inputValue(), "0");
    assert.match(await page.textContent("#panel-savings"), /Manual deposits use the household’s existing cash/);
    await nextDay();
    await nextDay();
    assert.ok(await page.locator("#panel-savings .chart path.line").count() > 10, "the charts draw");
    const households = await page.evaluate(() => globalThis.savings.rows.at(-1).households);
    assert.ok(households.active >= 2, `households ${JSON.stringify(households)}`);

    // Save from the household's own USD and book a BUCK receipt.
    await page.fill("#panel-savings input[aria-label='dollars to save']", "1000");
    await page.click("#panel-savings button:text-is('Save')");
    await idle();
    assert.match(await status(), /^Saved in BUCK\. Receipt #\d+/);
    const receiptRow = page.locator("#panel-savings li.receipt").first();
    await receiptRow.locator("button", { hasText: "Redeem" }).waitFor({ timeout: DAY_MS });

    // Pause, then one day, then paused again.
    await page.click("#panel-savings button:text-is('Pause')");
    await idle();
    await page.waitForFunction(() => /paused at day/.test(document.querySelector("#panel-savings .card-head .chip").textContent),
      null, { timeout: DAY_MS });
    const d0 = await day();
    await page.click("#panel-savings button:text-is('1 day')");
    await idle();
    await page.waitForFunction((d) => (globalThis.savings?.rows.at(-1)?.day ?? -1) === d + 1, d0, { timeout: DAY_MS });
    assert.equal(await day(), d0 + 1, "a step runs exactly one day");
    assert.ok(await page.evaluate(() => globalThis.savings.rows.at(-1).positions.some(
      (p) => p.label === "Custom household" && p.atRisk > 0)));

    // Redeem while paused, in BUCK to the featured household.
    await receiptRow.locator("button", { hasText: "Redeem" }).click();
    await idle();
    assert.match(await status(), /^Redeemed receipt #\d+ into the household wallet/);
    const payout = receiptRow.getByText("Paid to wallet", { exact: true })
      .locator("xpath=following-sibling::dd[1]").locator(".money").first();
    await payout.waitFor({ timeout: DAY_MS });
    assert.match(await payout.locator(".num").textContent(), /^[\d,]+\.\d{6}$/);
    assert.equal(await payout.locator(".unit").textContent(), "BUCK");

    // Each shock must trade in the next close after submission.
    await page.getByLabel("shock size, $ millions").fill("0.1");
    await page.getByLabel("shock days").fill("1");
    for (const [button, field] of [["BUCK supply", "shockSold"], ["BUCK demand", "shockBought"]]) {
      const before = await page.evaluate((key) => globalThis.savings.rows.at(-1)[key], field);
      const scheduledDay = (await day()) + 1;
      await page.getByRole("button", { name: button, exact: true }).click();
      await idle();
      assert.match(await status(), /Queued/);
      await page.getByRole("button", { name: "1 day", exact: true }).click();
      await idle();
      await page.waitForFunction((d) => globalThis.savings.rows.at(-1).day === d,
        scheduledDay, { timeout: DAY_MS });
      const after = await page.evaluate((key) => globalThis.savings.rows.at(-1)[key], field);
      if (field === "shockBought") {
        assert.equal(after - before, 100_000, `${button} spent the requested USDC at close ${scheduledDay}`);
      } else {
        assert.ok(after > before, `${button} received USDC by close ${scheduledDay}`);
      }
    }

    await openSettings(page);
    const previous = await page.evaluate(() => ({ rows: globalThis.savings.rows.map((r) => r.ref),
      tape: globalThis.savings.priceTape, sid: globalThis.savings.sid }));
    await page.getByLabel("prices", { exact: true }).selectOption("revert");
    await page.getByLabel("Price noise (%)", { exact: true }).fill("1");
    await page.getByRole("button", { name: "Apply to future prices" }).click();
    await idle();
    await page.waitForFunction(() => globalThis.savings.priceMode === "revert", null, { timeout: DAY_MS });
    const revised = await page.evaluate(() => ({ rows: globalThis.savings.rows.map((r) => r.ref),
      tape: globalThis.savings.priceTape, sid: globalThis.savings.sid, day: globalThis.savings.priceChangeDay }));
    assert.equal(revised.sid, previous.sid);
    assert.deepEqual(revised.rows, previous.rows);
    assert.equal(revised.day, previous.rows.length + 1);
    for (const [i, feed] of revised.tape.entries()) {
      assert.deepEqual(feed.slice(0, revised.day), previous.tape[i].slice(0, revised.day), "completed prices and the anchor stay fixed");
    }
    assert.notDeepEqual(revised.tape, previous.tape);
    await page.getByText("World settings", { exact: true }).click();
    await page.click("#panel-savings button:text-is('Run')");
    await idle();
    await page.waitForFunction((d) => globalThis.savings.rows.at(-1).day >= d, revised.day, { timeout: WORLD_MS });
    const switched = await page.evaluate((d) => globalThis.savings.rows.find((r) => r.day === d).ref, revised.day);
    assert.deepEqual(switched, revised.tape.map((feed) => feed[revised.day]), "the worker trades on the revised tape");

    // The pace, live: 0 s a day runs the world as fast as it goes.
    await page.fill("#panel-savings input[aria-label='seconds per day']", "0");
    await page.dispatchEvent("#panel-savings input[aria-label='seconds per day']", "change");
    await idle();
    await page.waitForFunction(() => globalThis.savings?.status?.pace === 0, null, { timeout: DAY_MS });

    // A new world with a farm borrower, independent cycles and noise.
    assert.equal(await page.evaluate(() => globalThis.savings.info.ticks_per_day), 4, "four ticks a day by default");
    const oldReference = await page.evaluate(() => globalThis.savings.rows[0].ref);
    await page.getByText("World settings", { exact: true }).click();
    await page.getByLabel("ticks per day", { exact: true }).selectOption("2");
    await page.getByLabel("Additional simulated household").selectOption("farm");
    await page.getByLabel("prices", { exact: true }).selectOption("sine");
    await page.getByLabel("LABR period (days)", { exact: true }).fill("9");
    await page.getByLabel("Annual USD inflation (%)", { exact: true }).fill("4");
    await page.getByLabel("Price noise (%)", { exact: true }).fill("1.5");
    page.once("dialog", (dlg) => dlg.accept());
    await page.getByRole("button", { name: "New world", exact: true }).click();
    await page.waitForFunction(() => globalThis.savings?.info?.borrower === "farm"
      && globalThis.savings.rows[1]?.borrower && globalThis.savings.priceTape, null, { timeout: WORLD_MS });
    const { info, rows } = await page.evaluate(() => ({ info: globalThis.savings.info, rows: globalThis.savings.rows.slice(0, 2) }));
    assert.equal(info.ticks_per_day, 2);
    assert.equal(info.prices[0], "sine");
    assert.notDeepEqual(rows[0].ref, oldReference, "the worker applies the selected tape");
    assert.notDeepEqual(rows[0].ref, rows[1].ref, "the commodity reference prices move");
    const tape = await page.evaluate(() => globalThis.savings.priceTape);
    for (const r of rows) assert.deepEqual(r.ref, tape.map((feed) => feed[r.day]), "the preview is the worker's tape");
    const forecast = page.locator("figure", { hasText: "Upcoming commodity reference prices" });
    await forecast.locator(".price-playhead").waitFor();
    const playhead = parseFloat(await forecast.locator(".price-playhead").evaluate((el) => el.style.left));
    assert.ok(playhead > 0, "the playhead follows simulated time");
    assert.equal(rows[0].borrower.baseline, 3_000_000);
    assert.ok(rows[1].borrower.paid > rows[0].borrower.paid, "the farmer pays the mortgage lender on the first payday");
    assert.ok(rows[1].borrower.mortgage < rows[0].borrower.mortgage, "the confirmed mortgage principal falls");
    await page.getByRole("heading", { name: "Farm land mortgage" }).waitFor();
    await page.getByText("BUCK principal outstanding", { exact: true }).waitFor();
    await page.getByText("Financial statements", { exact: true }).click();
    await page.getByText("USD mortgage reconciliation", { exact: true }).waitFor();
    assert.equal(rows[1].borrower.statement.buck.other_cash, "0");
    assert.equal(rows[1].borrower.statement.mortgage.other_cash, "0");
    assert.ok(BigInt(rows[1].borrower.statement.mortgage.interest) > 0n);
    assert.ok(await page.locator("figure", { hasText: "Debt remaining (USD)" }).locator("path.line").count() >= 2);
    assert.deepEqual(errors, []);
  });
