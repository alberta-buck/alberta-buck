import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ownerLabour } from "../src/agents/owner-labour.js";

const fixture = JSON.parse(readFileSync(new URL("../../../test/fixtures/owner-labour.json", import.meta.url)));
const amounts = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) =>
  [key, typeof value === "string" ? BigInt(value) : value]));

for (const { name, overrides, expected } of fixture.cases) {
  test(name, () => assert.deepEqual(ownerLabour(amounts({ ...fixture.inputs, ...overrides })), amounts(expected)));
}

test("owner labour requires a positive price and integer rates and amounts", () => {
  for (const overrides of [{ usd_per_buck: 0n }, { k_bp: 1.5 }, { premium_bp: 10_001 }, { cash_usdc: -1n }]) {
    assert.throws(() => ownerLabour({ ...amounts(fixture.inputs), ...overrides }), RangeError);
  }
});
