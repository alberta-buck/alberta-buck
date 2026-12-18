import assert from "node:assert/strict";
import { test } from "node:test";
import { operatingFrame } from "./business-settlements.js";

test("the example farm uses the large wallet and reconciled settlements", async () => {
  const baseline = await operatingFrame(undefined);
  const farm = await operatingFrame("true");
  const cohorts = farm.business_cohorts;
  assert.equal(cohorts.at(-1).label, "Example farm");
  assert.equal(cohorts.at(-1).businesses, 1);
  assert.equal(cohorts.at(-1).reserve_days, 56);
  assert.ok(BigInt(farm.payroll_arrears_buck) > 0n);
  assert.ok(BigInt(farm.spending_buck) > 0n);
  for (const [field, aggregate] of [
    ["buck", "business_buck"], ["payroll_buck", "payroll_buck"],
    ["payroll_arrears_buck", "payroll_arrears_buck"], ["spending_buck", "spending_buck"],
    ["supplier_paid_buck", "supplier_buck"], ["supplier_received_buck", "supplier_buck"],
  ]) {
    assert.equal(cohorts.reduce((sum, firm) => sum + BigInt(firm[field]), 0n), BigInt(farm[aggregate]));
  }
  assert.equal(baseline.business_cohorts.at(-1).label, "Large businesses");
  assert.equal(baseline.business_cohorts.at(-1).businesses, 4);
  farm.businesses = baseline.businesses;
  Object.assign(cohorts.at(-1), { label: "Large businesses", businesses: 4 });
  assert.deepEqual(farm, baseline);
});
