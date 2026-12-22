// Pre-activity settlement between an operating economy and an external owner
// of modeled commercial property. The insurer activates one ordinary facility.
import { zeroAddress } from "viem";
import { netTransferValue } from "../net-world.js";

const WAD = 10n ** 18n;
const NET_SCALE = 10n ** 36n;
const PREMIUM_RATE_BP = 25n;
const PREMIUM_SHARE_WAD = PREMIUM_RATE_BP * 10n * WAD / 10_000n;
const OWNER_KEY = { address: "operating:legacy-asset-owner" };
const started = new WeakSet();
const ceilDiv = (a, b) => (a + b - 1n) / b;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

const wire = (data) => JSON.parse(JSON.stringify(data, (_, value) =>
  typeof value === "bigint" ? String(value) : value));

/** Settle preflighted orders once, during isolated world initialization.
 *  Both legs use real token transfers by ordinary public holders, with matched
 *  consideration at the supplied parity. A failed transaction aborts startup
 *  and its simulated world must be discarded. Trade execution begins only
 *  after all orders, the insured draw and reserve funding have been checked.
 */
export async function settleOperatingOpening(world, orders, { reference } = {}) {
  const { num, den, basis } = reference ?? {};
  if (typeof num !== "bigint" || typeof den !== "bigint" || num <= 0n || den <= 0n) {
    throw new Error("Opening settlement requires a positive reference price");
  }
  if (started.has(world)) throw new Error("Opening settlement already started for this world");
  const summary = { reference_num: num, reference_den: den, reference_basis: basis ?? null,
    requested_buck: 0n, requested_usdc: 0n, issued_buck: 0n, settled_buck: 0n, settled_usdc: 0n,
    unfilled_buck: 0n, supply_before_buck: null, supply_after_buck: null,
    issuer: null, funding: null, settlements: [] };
  if (!orders.length) return wire(summary);
  if (world.accounting !== "net") throw new Error("Opening settlement requires canonical BUCK accounting");
  const { session, buck, usdc, reg, simlp } = world;
  const buckBalance = (address) => session.call(buck, "balanceOf", [address]);
  const usdcBalance = (address) => session.call(usdc, "balanceOf", [address]);

  const unique = new Set();
  for (const { wallet, buck: quantity, usdc: consideration } of orders) {
    if (typeof quantity !== "bigint" || quantity <= 0n || consideration !== ceilDiv(quantity * num, den)) {
      throw new Error("Opening order must have positive BUCK and exact rounded-up USDC consideration");
    }
    const address = wallet.address.toLowerCase();
    if (world.holderAddress(wallet.key).toLowerCase() !== address || same(simlp.address, address)
        || wallet.key.address === OWNER_KEY.address || unique.has(address)) {
      throw new Error("Opening order requires a distinct operating holder proxy");
    }
    unique.add(address);
    summary.requested_buck += quantity;
    summary.requested_usdc += consideration;
  }
  started.add(world);
  const ordinaryPublic = async (address) =>
    await session.call(reg, "isPublicIdentity", [address]) &&
    await session.call(reg, "isVerified", [address]) &&
    !await session.call(reg, "isCarrying", [address]);
  if (!await ordinaryPublic(simlp.address)) throw new Error("Opening funding source must be an ordinary public holder");
  const balances = [];
  for (const { wallet, usdc: consideration } of orders) {
    const { address } = wallet;
    if (!await ordinaryPublic(address)) throw new Error("Opening buyer must be an ordinary public holder");
    const [buckBefore, usdcBefore] = await Promise.all([buckBalance(address), usdcBalance(address)]);
    if (usdcBefore < consideration) throw new Error(`Unfunded opening order for ${wallet.key.address}`);
    balances.push({ buck_before: buckBefore, usdc_before: usdcBefore });
  }
  summary.supply_before_buck = summary.supply_after_buck = await session.call(buck, "totalSupply");

  if (!session.webevm) throw new Error("Opening settlement needs the WebEVM simulation clock");
  // Opening balances coexist at one instant. Ordinary BUCK would otherwise
  // incur demurrage between the two legs of the opening exchange.
  const setBlockInterval = (seconds) => session.webevm.request({
    method: "anvil_setBlockTimestampInterval", params: [seconds],
  });
  await setBlockInterval(0);
  try {
    return await settleAtOpening(world, orders, balances, summary);
  } finally {
    await setBlockInterval(session.blockSeconds);
  }
}

async function settleAtOpening(world, orders, balances, summary) {
  const { session, buck, usdc, kctrl, simlp, netCreditOps, netMarket, netSettlementOps } = world;
  const buckBalance = (address) => session.call(buck, "balanceOf", [address]);
  const usdcBalance = (address) => session.call(usdc, "balanceOf", [address]);
  const { reference_num: num, reference_den: den } = summary;
  const issuer = await world.proxyFor(OWNER_KEY);
  const insurer = world.operator.account.address;
  const pool = await session.call(buck, "insurerPool", [insurer]);
  const [issuerBuck, issuerUsdc] = await Promise.all([buckBalance(issuer.address), usdcBalance(issuer.address)]);
  if (issuerBuck || issuerUsdc) throw new Error("Legacy asset owner already holds cash");
  await session.send(kctrl, "compute", [], { tag: "opening:compute" });
  const [k, factor, sourceBefore] = await Promise.all([
    session.call(kctrl, "currentBuckK"), session.call(kctrl, "fundingFactor"), buckBalance(simlp.address),
  ]);
  if (k <= PREMIUM_SHARE_WAD) {
    summary.unfilled_buck = summary.requested_buck;
    summary.refusal = "Opening K cannot cover the financed premium";
    return wire(summary);
  }
  const face = ceilDiv(summary.requested_buck * WAD, k - PREMIUM_SHARE_WAD);
  const premium = face * PREMIUM_SHARE_WAD / WAD;
  const required = premium * factor / WAD;
  const funding = summary.funding = {
    source_address: simlp.address, source_description: "SimLP idle BUCK from existing insured LP issuance",
    factor_wad: factor, required_buck: required, advanced_buck: 0n, returned_buck: 0n,
    source_before_buck: sourceBefore, source_after_buck: sourceBefore,
    shortfall_buck: required > sourceBefore ? required - sourceBefore : 0n, advance_tx: null, return_tx: null,
  };
  if (funding.shortfall_buck) {
    summary.unfilled_buck = summary.requested_buck;
    summary.refusal = "SimLP idle BUCK is insufficient for the opening funding gate";
    return wire(summary);
  }

  await world.pledgeInsured(OWNER_KEY, [face], PREMIUM_RATE_BP, { tag: "opening:legacy-property" });
  const [facilityId] = world._credits.get(OWNER_KEY.address);
  const quote = await netCreditOps.quoteIssue(facilityId, face);
  if (quote.premium !== premium || quote.reserveRequired !== required || quote.maxSpendable < summary.requested_buck) {
    throw new Error("Opening insured issuance quote changed");
  }
  const transferBuck = async (from, to, amount, tag) => {
    const receipt = await netMarket.execute(from, buck, "transfer", [to, amount], { tag });
    const delivered = netTransferValue(buck, receipt, from.address, to);
    if (delivered.count !== 1 || delivered.nominal !== amount || delivered.netScaled !== amount * NET_SCALE) {
      throw new Error("Opening BUCK transfer evidence mismatch");
    }
    return receipt.transactionHash;
  };
  if (required) {
    funding.advance_tx = await transferBuck(simlp, issuer.address, required, "opening:reserve-advance");
    funding.advanced_buck = required;
  }
  const issued = await netCreditOps.issue(issuer, facilityId, face, summary.requested_buck, quote.premium, pool);
  const facility = await netCreditOps.facility(facilityId);
  const premiumTransfer = netTransferValue(buck, issued, zeroAddress, pool);
  if (!same(facility.owner, issuer.address) || facility.face !== face || facility.activated !== face
      || facility.issued !== summary.requested_buck + premium || facility.premiumNominal !== premium
      || !same(facility.insurerPool, premium ? pool : zeroAddress)
      || premiumTransfer.count !== (premium ? 1 : 0) || premiumTransfer.netScaled !== premium * NET_SCALE) {
    throw new Error("Opening insured issuance evidence mismatch");
  }
  summary.issued_buck = facility.issued;
  // The issuance gate takes a balance snapshot. Return the existing BUCK
  // advance after issuance and before any customer settles.
  if (required) {
    funding.return_tx = await transferBuck(issuer, simlp.address, required, "opening:reserve-return");
    funding.returned_buck = required;
  }
  funding.source_after_buck = await buckBalance(simlp.address);
  if (funding.source_after_buck !== sourceBefore) throw new Error("Opening BUCK reserve return mismatch");

  for (const [i, { wallet, buck: quantity, usdc: consideration }] of orders.entries()) {
    const payment = await netSettlementOps.payExact(wallet, issuer.address, consideration);
    const buckTx = await transferBuck(issuer, wallet.address, quantity, "opening:legacy-sale");
    const [buckAfter, usdcAfter] = await Promise.all([buckBalance(wallet.address), usdcBalance(wallet.address)]);
    const before = balances[i];
    if (buckAfter - before.buck_before !== quantity || before.usdc_before - usdcAfter !== consideration) {
      throw new Error("Opening buyer balance reconciliation failed");
    }
    summary.settlements.push({ wallet: wallet.key.address, address: wallet.address,
      buck: quantity, usdc: consideration, ...before, buck_after: buckAfter, usdc_after: usdcAfter,
      buck_tx: buckTx, usdc_tx: payment.receipt.transactionHash });
    summary.settled_buck += quantity;
    summary.settled_usdc += consideration;
  }
  const [buckAfter, usdcAfter, supplyAfter] = await Promise.all([
    buckBalance(issuer.address), usdcBalance(issuer.address), session.call(buck, "totalSupply"),
  ]);
  if (buckAfter !== 0n || usdcAfter !== summary.settled_usdc || supplyAfter - summary.supply_before_buck !== facility.issued) {
    throw new Error("Opening issuer balance reconciliation failed");
  }
  summary.supply_after_buck = supplyAfter;
  summary.issuer = { address: issuer.address, credit_id: facilityId, insurer, insurance_pool: pool,
    collateral_description: "Modeled legacy commercial property held outside the token economy",
    collateral_value_basis: "Insured BUCK face valued at opening reference parity",
    collateral_usdc: ceilDiv(face * num, den), k_wad: k, face_buck: face, activated_buck: facility.activated,
    liability_buck: facility.issued, premium_buck: premium, premium_rate_bp: PREMIUM_RATE_BP,
    buck_balance: buckAfter, usdc_balance: usdcAfter, issuance_tx: issued.transactionHash };
  return wire(summary);
}
