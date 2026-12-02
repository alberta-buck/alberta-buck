// Local integration check. Pass an independently built Panoptic v2 out/ directory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, parseEventLogs, zeroAddress, zeroHash } from "viem";
import { linkArtifact } from "../src/artifacts.js";
import { advanceTime } from "../src/buckworld.js";
import identity from "../src/identity.js";
import { loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { buildEquilibriumWorld } from "../src/scenarios/eqworld.js";
import { SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";

const out = process.argv[2];
if (!out) throw new Error("Usage: node core/js/bin/panoptic-buck-smoke.mjs /path/to/panoptic-v2-core/out");

function panoptic(source, contract = source) {
  const { abi, bytecode } = JSON.parse(readFileSync(join(out, `${source}.sol`, `${contract}.json`), "utf8"));
  return { abi, bytecode: bytecode.object, linkReferences: bytecode.linkReferences };
}

const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
const world = await buildEquilibriumWorld(session, loadAnyArtifact, {
  identity, urArtifact: JSON.parse(readFileSync(join(repoRoot(), "alberta_buck/sim/artifacts/UniversalRouter.json"), "utf8")),
});
const { buck, reg, v3f } = world;
const [token] = world.tokens;
const account = session.account;

const deploy = (name, artifact, args = []) => session.deploy(artifact, args, { name, gas: 15_000_000n });
const math = await deploy("PanopticMath", panoptic("PanopticMath"));
const libraries = { "contracts/libraries/PanopticMath.sol:PanopticMath": math.address };
const helper = await deploy("InteractionHelper", linkArtifact(panoptic("InteractionHelper"), libraries));
libraries["contracts/libraries/InteractionHelper.sol:InteractionHelper"] = helper.address;
const sfpm = await deploy("SemiFungiblePositionManagerV3", panoptic("SemiFungiblePositionManagerV3"),
  [v3f.address, 2_100n * 10n ** 18n, 10_000n]);
// Panoptic v2 build-config-v3.json's blue-chip parameters, with local governance and no builder.
const risk = await deploy("RiskEngineV2", panoptic("RiskEngine", "RiskEngineV2"), [account.address, zeroAddress, zeroHash,
  [9_000_000n, 9_000_000n, 4_533_471_891_108_855_828_971_580n, 724n, 149, 513, 90_000, 10_750_000,
    2_000_000n, 100_000n, 1_000_000n, 4n, 5_000_000n, 6_666_667n, 9_000_000n, 26n, 2_000_000n,
    3, 250, 5000, 4000, 634_195_839n]]);
const poolArt = linkArtifact(panoptic("PanopticPool", "PanopticPoolV2"), libraries);
const trackerArt = linkArtifact(panoptic("CollateralTracker", "CollateralTrackerV2"), libraries);
const poolImpl = await deploy("PanopticPoolV2", poolArt, [sfpm.address]);
const trackerImpl = await deploy("CollateralTrackerV2", trackerArt);
const factory = await deploy("PanopticFactoryV3", linkArtifact(panoptic("PanopticFactoryV3"), libraries),
  [sfpm.address, v3f.address, poolImpl.address, trackerImpl.address, [], [], []]);
await session.send(factory, "deployNewPool", [buck.address, token.erc20.address, world.fees.buck, risk.address, 0n],
  { gas: 10_000_000n });
const poolAddress = await session.call(factory, "getPanopticPool", [token.poolBuck.address, risk.address]);
const pool = session.contractAt(poolArt.abi, poolAddress);
const t0 = await session.call(token.poolBuck, "token0");
const buckIndex = t0.toLowerCase() === buck.address.toLowerCase() ? 0 : 1;
const trackerAt = async (index) => session.contractAt(trackerArt.abi, await session.call(pool, `collateralToken${index}`));
const tracker = await trackerAt(buckIndex);
assert.equal((await session.call(tracker, "asset")).toLowerCase(), buck.address.toLowerCase());

const [pk, cipher] = await Promise.all([session.call(reg, "pkOf", [account.address]),
  session.call(reg, "ciphertextOf", [account.address])]);
await session.send(reg, "bindContract", [poolAddress, pk, cipher, true, true]);
const holder = await world.proxyFor(account);
const exec = (target, functionName, args) => session.send(holder, "exec", [target.address,
  encodeFunctionData({ abi: target.abi, functionName, args })], { gas: 5_000_000n });
await world.fiatIn(account, 2_000_000_000n);
await world.buyBuck(2_000_000_000n, account);

const deposit = 1_000_000_000n, requested = 500_000_000n;
await exec(buck, "approve", [tracker.address, deposit]);
await exec(tracker, "deposit", [deposit, holder.address]);
const holderShares = await session.call(tracker, "balanceOf", [holder.address]);
assert.ok(holderShares > 0n);

const assetIndex = 1 - buckIndex;
const assetTracker = await trackerAt(assetIndex);
const unit = 10n ** BigInt(token.dec);
await session.send(token.erc20, "mint", [holder.address, 100n * unit]);
await exec(token.erc20, "approve", [assetTracker.address, 100n * unit]);
await exec(assetTracker, "deposit", [100n * unit, holder.address]);
const [, tick] = await session.call(token.poolBuck, "slot0");
const spacing = await session.call(token.poolBuck, "tickSpacing");
const strike = (Math.floor(tick / spacing) + (assetIndex === 0 ? 20 : -20)) * spacing;
// Encode one short leg in v2's TokenId layout. A call's TOKEN is both the
// position-size basis and the asset deposited into the out-of-range band.
const call = (await session.call(pool, "poolId")) | (BigInt(2 + assetIndex) << 64n)
  | (BigInt(assetIndex) << 73n) | (BigInt.asUintN(24, BigInt(strike)) << 76n) | (4n << 100n);
const limits = [[tick - spacing, tick + spacing, 0]];
await exec(pool, "dispatch", [[call], [call], [10n * unit], limits, false, 0n]);
assert.equal(await session.call(pool, "numberOfLegs", [holder.address]), 1n);
assert.ok((await session.call(assetTracker, "getPoolData"))[1] > 0n);
await exec(pool, "dispatch", [[call], [], [0n], limits, false, 0n]);
assert.equal(await session.call(pool, "numberOfLegs", [holder.address]), 0n);

await advanceTime(world, 365 * 86_400);

const [gross, net] = await session.call(buck, "accountBalancesScaled", [poolAddress]);
assert.ok(gross > net && net > 0n, "one year creates a carried fee");
const receipt = await exec(tracker, "withdraw", [requested, holder.address, holder.address]);
const [transfer] = parseEventLogs({ abi: buck.abi, logs: receipt.logs, eventName: "NetValueTransfer" });
assert.equal(transfer.args.from.toLowerCase(), poolAddress.toLowerCase());
assert.equal(transfer.args.to.toLowerCase(), holder.address.toLowerCase());
assert.equal(transfer.args.nominal, requested);
const received = transfer.args.netScaled / 10n ** 36n;
assert.ok(received < requested && received > 0n, "nominal withdrawal delivers less net BUCK");
assert.deepEqual(session.mismatches, []);
console.log(JSON.stringify({ pair: `${token.sym}/BUCK`, coveredCallOpenedAndClosed: true, deposit, holderShares, requested,
  received, sourceCarryBp: (gross - net) * 10_000n / gross }, (_, value) => typeof value === "bigint" ? String(value) : value));
