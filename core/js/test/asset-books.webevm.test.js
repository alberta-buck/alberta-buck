import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ASSET_YEARS, AssetBooks, FIRM_WEAR, KINDS, outputPpm } from "../src/agents/asset-books.js";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, growthSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));
const near = (a, b, tolerance) => assert.ok(Math.abs(Number(a) / Number(b) - 1) < tolerance, `${a} is not near ${b}`);

/** An economy with one firm that pays from a purse, and no chain. */
function economy({ purse = 10n ** 18n, behind = 0n } = {}) {
  const firm = { wallet: { address: "0x1" }, capitalBp: 1n, wageDue: 0n, wageArrears: behind, supplierArrears: 0n };
  return { citizens: 100, businesses: [firm], adoptionBp: 10_000, purse,
    openingYearlyWages() { return BigInt(this.citizens) * 1_000_000_000n; },
    dailySettlements: () => [{ wage: 0n, invoice: 0n }], protectedCash: () => 0n,
    async balance(world, wallet, token) { return token ? 0n : this.purse; },
    async transfer(world, from, to, amount) { const paid = amount < this.purse ? amount : this.purse; this.purse -= paid; return paid; } };
}
const books = (sets) => new AssetBooks({ insuredPct: 20, renewalPct: 100, technologyPct: 0, ...sets });
async function years(b, e, n) {
  for (let day = 0; day <= 365 * n; day++) {
    b.mark(e);
    await b.step({ usdc: {} }, e, day, { num: 1n, den: 1n });
  }
  return [...b.rows.values()][0];
}

test("assets hold their value when renewed, wear out when not, and take output with them", async () => {
  near(Object.values(KINDS).reduce((sum, { share }) => sum + share, 0), 1, 1e-12);
  const kept = books(), row = await years(kept, economy(), 3);
  near(row.value, 130_000_000_000, 1e-9);
  assert.equal(kept.output, 1_000_000n);
  assert.equal(kept.insured([...kept.rows.keys()][0]), row.value / 5n);
  const worn = books({ renewalPct: 0 }), left = await years(worn, economy(), 3);
  near(left.value, 130_000_000_000 * Math.exp(-FIRM_WEAR * 3), .005);
  near(worn.output, outputPpm(Number(left.value) / 130e9), .001);
  // A firm that cannot pay its wages runs down as if it had chosen to.
  const broke = books(), bare = await years(broke, economy({ purse: 0n, behind: 1n }), 3);
  assert.equal(bare.value, left.value);
});

test("better methods raise output without assets, and newcomers bring theirs", async () => {
  const b = books({ technologyPct: 2 }), e = economy();
  await years(b, e, 1);
  near(b.output, 1_020_000, .0005);
  e.citizens = 150;
  b.mark(e);
  assert.equal(b.perPersonPpm, 1_000_000n);
  near([...b.rows.values()][0].value, 150 * 1e9 * ASSET_YEARS, 1e-9);
});

test("firms buy what earns the yield and repay the BUCKs it as it wears", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...growthSettings, "scenario.borrower": "" }) });
  await sim.boot();
  let row;
  while (sim.day <= 28) {
    row = await sim.step();
    assert.ok(BigInt(row.supply_breakdown.holders.other) < 100n && BigInt(row.supply_breakdown.issuers.other) < 100n);
  }
  const op = row.operating_economy, bought = BigInt(op.asset_bought_buck);
  assert.ok(op.assets_wanted_ppm > op.assets_a_person_ppm && bought > 0n);
  near(op.asset_renewed_buck, op.asset_worn_buck, .2);          // losing firms let some of theirs run down
  assert.ok(op.output_a_person_ppm > 1_000_000);
  assert.equal(row.supply_breakdown.issuers.businesses, op.firm_debt_buck);
  assert.ok(BigInt(op.firm_term_buck) > 0n && BigInt(op.firm_term_buck) <= BigInt(op.firm_debt_buck));
  assert.ok(BigInt(op.firm_term_buck) < bought * 45n / 100n);        // no more than the loans they replace
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
});

