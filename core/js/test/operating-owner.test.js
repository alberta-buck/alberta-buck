import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { operatingOwnerBids, operatingOwnerReservePct } from "../src/agents/operating-owner.js";

const fixture = JSON.parse(readFileSync(new URL("../../../test/fixtures/operating-owner.json", import.meta.url)));
const raw = (values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, BigInt(value)]));

for (const entry of fixture.cases) {
  test(entry.name, () => {
    const bids = operatingOwnerBids(raw({ ...fixture.base, ...entry.overrides }));
    assert.equal(bids.length, entry.count);
    assert.deepEqual(bids[0] ?? null, entry.first && raw(entry.first));
    assert.ok(bids.slice(1).every((bid, index) => bid.purchase_buck < bids[index].purchase_buck));
  });
}

test("owner reserve percentage is optional and integral", () => {
  assert.equal(operatingOwnerReservePct({}), 0);
  assert.equal(operatingOwnerReservePct({ "scenario.operating_owner_reserve_pct": 100 }), 100);
  for (const value of [".5", 1.5, -1, 101]) {
    assert.throws(() => operatingOwnerReservePct({ "scenario.operating_owner_reserve_pct": value }), /must be an integer/);
  }
});
