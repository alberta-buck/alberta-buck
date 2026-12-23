import test from "node:test";
import assert from "node:assert/strict";
import { receiptReader } from "../src/scenarios/savings-receipts.js";
import { supplySlices, RING } from "../sandbox/src/savings/supply.js";
import { savingsDiagnostics } from "../sandbox/src/savings/diagnostics.js";

test("read actual owners after transfers, increases, partial exits, burns and treasury holdback", async () => {
  const positions = [["seed", 50n], ["lp", 20n], ["sav", 15n], ["citizen", 10n], ["new", 5n]];
  const session = {
    client: { getBlock: async () => ({ number: 1n }) }, account: { address: "seed" },
    contractAt: (_, address) => ({ address }),
    call: async (contract, name, [id]) => {
      if (name === "receipt") return "receipt";
      if (name === "nextId") return BigInt(positions.length + 1);
      const [owner, held] = positions[Number(id) - 1];
      if (name === "holdings") return [held, 1n];
      assert.equal(name, "ownerOf");
      assert.equal(contract.address, "receipt");
      assert.ok(held > 0n);
      return owner;
    },
  };
  const sim = {
    world: { session, basket: {}, simlp: { address: "lp" }, net: { fund: { address: "fund" } },
      operator: { account: {} }, machine: {}, _proxies: new Map(), holderAddress: (a) => a.address },
    operatingEconomy: { savings: { address: "citizen" }, citizen: {}, midTerm: {}, businesses: [] },
    shock: { account: {} },
    pop: { members: [{ p: { role: "saver" }, account: { address: "sav" } }] },
  };
  const read = receiptReader();
  const first = await read(sim, { N: "100", NT: "0", E: "100" });
  assert.deepEqual(first.shares, { deployer: "50", simlp: "20", saver: "15", citizens: "10", other: "5", treasury: "0" });
  positions[0] = ["seed", 0n];
  positions[1] = ["SAV", 20n];
  positions[2] = ["sav", 12n];
  positions[3] = ["citizen", 15n];
  positions.push(["fund", 3n]);
  const last = await read(sim, { N: "56", NT: "1", E: "112" });
  assert.deepEqual(last.shares, { saver: "32", citizens: "15", other: "5", jubilee_fund: "3", treasury: "1" });
  assert.deepEqual(last.receipts, { saver: 2, citizens: 1, other: 1, jubilee_fund: 1 });
  const rows = [{ day: 0, basketOwnership: first }, { day: 30, basketOwnership: last }];
  const data = supplySlices(rows, 1, "shares", 30);
  const slice = (key) => data.slices.find((s) => s.key === key);
  assert.equal(slice("deployer").growth, -1);
  assert.equal(slice("saver").delta, 17n);
  assert.equal(slice("saver").mark, 64n);
  assert.equal(slice("treasury").receipts, 0);
  assert.equal(slice("other").radius, RING); // mark doubled while the number of shares stayed fixed
  assert.equal(slice("other").mark, 10n);
  assert.equal(data.total.delta, -44n);
  const filtered = supplySlices(rows, 0, "withoutSeed", 1);
  assert.equal(filtered.total.now, 30n);
  assert.equal(filtered.total.receipts, 3);
  assert.equal(filtered.total.mark, 30n);
  const saver = filtered.slices.find((s) => s.key === "saver");
  assert.equal(saver.share, .5);
  assert.equal(saver.mark, 15n);
  assert.equal(supplySlices(rows, 1, "withoutSeed", 30).total.delta, 26n);
  await assert.rejects(read(sim, { N: "55", NT: "1", E: "112" }), /do not match/);
  const { daily } = savingsDiagnostics({ rows: [...rows, { day: 31, basketOwnership: {
    ...last, shares: { ...last.shares, "private-address": "1" }, receipts: { ...last.receipts, "private-address": 1 },
  } }] });
  assert.deepEqual(daily[2].basketOwnership, last);
});
