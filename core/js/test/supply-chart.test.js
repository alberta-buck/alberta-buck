import test from "node:test";
import assert from "node:assert/strict";
import { RING, RADIUS_RANGE, supplySlices, sectorPath } from "../sandbox/src/savings/supply.js";

const close = (day, basket, simlp) => ({ day, supplyBreakdown: {
  issuers: { basket: String(basket), simlp: String(simlp) }, holders: { citizens: String(basket + simlp) },
} });

test("current angle is independent of the selected growth window and total supply", () => {
  const rows = [close(0, 200, 40), close(23, 100, 50), close(29, 90, 60), close(30, 100, 60)];
  const [day, week, month] = [1, 7, 30].map((d) => supplySlices(rows, 3, "issuers", d));
  for (const { slices: [first, last] } of [day, week, month]) {
    assert.equal(first.share, .625);
    assert.equal(first.endAngle, .625 * 2 * Math.PI);
    assert.equal(first.endAngle, last.startAngle);
    assert.equal(last.endAngle, 2 * Math.PI);
  }
  assert.equal(day.total.delta, 10n);
  assert.equal(day.slices[0].growth, 10 / 90);
  assert.ok(day.slices[0].radius > RING);
  assert.equal(week.slices[0].radius, RING);
  assert.equal(month.slices[0].radius, RING - RADIUS_RANGE);
  assert.equal(month.slices[1].radius, RING + RADIUS_RANGE);
  assert.equal(month.slices[0].growth, -.5);
});

test("missing history has no growth, new and vanished groups stay identifiable", () => {
  const rows = [close(0, 2, 0), close(7, 0, 3)];
  const missing = supplySlices(rows, 1, "issuers", 1);
  assert.equal(missing.from, null);
  assert.equal(missing.slices[0].delta, null);
  assert.equal(missing.slices[0].radius, RING);
  const { slices: [gone, started] } = supplySlices(rows, 1, "issuers", 7);
  assert.equal(gone.growth, -1);
  assert.equal(sectorPath(gone), "");
  assert.equal(started.isNew, true);
  assert.equal(started.growth, null);
  assert.equal(started.share, 1);
  assert.equal(sectorPath(started).match(/A /g).length, 4);
  assert.equal(supplySlices(rows, 1, "holders", 7).slices[0].growth, .5);
  assert.equal(supplySlices([{ day: 0 }], 0, "issuers", 1), null);
});

test("changes preserve micro-BUCKs above Number's exact range", () => {
  const v = 10000000000000000n;
  const rows = [close(1, v, 0n), close(2, v + 1n, 0n)];
  assert.equal(supplySlices(rows, 1, "issuers", 1).slices[0].delta, 1n);
});
