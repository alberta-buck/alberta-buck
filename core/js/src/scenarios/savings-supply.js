import { parseAbi } from "viem";

const claimBookAbi = parseAbi(["function deferredPrincipal() view returns (uint256)"]);

function amount(raw) {
  if (!(typeof raw === "bigint" || typeof raw === "string" && /^\d+$/.test(raw))) {
    throw new Error("Missing BUCK amount");
  }
  const value = BigInt(raw);
  if (value < 0n) throw new Error("Negative BUCK amount");
  return value;
}

const sum = (values) => values.reduce((total, value) => total + amount(value), 0n);

function reconcile(supply, groups) {
  const rest = amount(supply) - sum(Object.values(groups));
  return Object.fromEntries(Object.entries({ ...groups, other: amount(rest) })
    .map(([group, value]) => [group, String(value)]));
}

export async function readSupplyPools(world) {
  const tokenPools = world.tokens.map((token) => token.poolBuck.address);
  const net = (address) => world.session.call(world.buck, "netBalanceOf", [address]);
  const [pool_buck_usdc, ...tokens] = await Promise.all([world.poolUB.address, ...tokenPools].map(net));
  return { pool_buck_usdc, pools_token_buck: sum(tokens) };
}

/** Outstanding principal and current net cash partition the same supply.
 * The remainder includes sub-micro balances truncated for each wallet. */
export async function readSupplyBreakdown(sim, frame, pools, basketCash) {
  if (!pools) throw new Error("Missing net pool balances");
  const { pool_buck_usdc, pools_token_buck } = pools;
  const { world: w, operatingEconomy: op } = sim;
  const { session: s, buck, credit, machine: { desk }, basket, simlp } = w;
  const shock = w._proxies.get(sim.shock.account.address)?.address;
  const openingProperty = op?.matureOpening?.settlement?.issuer?.address;
  const rawHolders = {
    basket: [basket.address],
    simlp: [simlp.address],
    opening_depositor: sim.depositor?.proxy ? [sim.depositor.proxy.address] : [],
    owners: sim.owners ? sim.owners.cohorts.filter((c) => !c.legacy).map((c) => c.address) : [],
    community_lp: sim.liquidity ? [sim.liquidity.lp.address] : [],
    desk: desk ? [desk.address] : [],
    opening_property: openingProperty ? [openingProperty] : [],
    shock: shock ? [shock] : [],
    ...(op?.projects ? { projects: [op.projects.wallet.address] } : {}),
    jubilee_fund: [w.net.fund.address],
    insurer: [w.poolAcct, w.operator.account.address],
    treasury: [w.gov],
  };
  const addresses = [w.poolUB.address, ...w.tokens.map((token) => token.poolBuck.address),
    ...Object.values(rawHolders).flat()];
  if (op) addresses.push(op.citizen.address, op.midTerm.address, op.savings.address,
    ...op.businesses.map((firm) => firm.wallet.address));

  const { number: blockNumber } = await s.client.getBlock();
  let householdPrincipal = 0n, householdCash = 0n;
  for (const member of sim.pop.members) {
    const mark = member.ledger.at(-1);
    if (mark?.day !== frame.day || mark.markBlock !== blockNumber) throw new Error("Stale household mark");
    addresses.push(w.holderAddress(member.account));
    if (member.savings) addresses.push(member.savings.address);
    if (member.wallet) addresses.push(member.wallet.address);
    householdPrincipal += amount(mark.drawn);
    householdCash += sum([mark.held, mark.savingsHeld, mark.wallet]);
  }
  if (new Set(addresses.map((address) => address.toLowerCase())).size !== addresses.length) {
    throw new Error("Overlapping BUCK custody");
  }

  const read = (contract, name, args) => s.call(contract, name, args, { blockNumber });
  const principalOf = async ([owner, ...more]) => {
    if (!owner) return 0n;
    if (more.length) return sum(await Promise.all([owner, ...more].map((one) => principalOf([one]))));
    const count = await read(credit, "balanceOf", [owner]);
    const principals = await Promise.all(Array.from({ length: Number(count) }, async (_, index) => {
      const id = await read(credit, "tokenOfOwnerByIndex", [owner, BigInt(index)]);
      const [principal] = await read(credit, "issuanceOf", [id]);
      return principal;
    }));
    return sum(principals);
  };
  const deferredPrincipal = async () => {
    const address = await read(buck, "claimBook");
    return read(s.contractAt(claimBookAbi, address), "deferredPrincipal");
  };
  const [simlpPrincipal, ownersPrincipal, deskPrincipal, propertyPrincipal, shockPrincipal, deferred,
    firmsPrincipal, basketPrincipal, cash] = await Promise.all([
    principalOf(rawHolders.simlp), principalOf(rawHolders.owners), principalOf(rawHolders.desk), principalOf(rawHolders.opening_property),
    principalOf(rawHolders.shock), deferredPrincipal(),
    op?.firmCredit.lines.size ? principalOf(op.businesses.map((firm) => firm.wallet.address)) : null, frame.sv?.L ?? read(basket, "lien"),
    Promise.all(Object.entries(rawHolders).map(async ([group, owners]) => [group,
      group === "basket" && basketCash != null ? basketCash
        : sum(await Promise.all(owners.map((owner) => read(buck, "netBalanceOf", [owner]))))])),
  ]);
  const operating = frame.operating_economy;
  return {
    issuers: reconcile(frame.supply, {
      basket: basketPrincipal, simlp: simlpPrincipal, owners: ownersPrincipal, opening_property: propertyPrincipal,
      households: householdPrincipal, desk: deskPrincipal, ...(firmsPrincipal == null ? {} : { businesses: firmsPrincipal }), shock: shockPrincipal, jubilee_deferred: deferred,
    }),
    holders: reconcile(frame.supply, {
      pool_buck_usdc, pools_token_buck, ...Object.fromEntries(cash), households: householdCash,
      citizens: op ? operating.citizen_buck : 0n,
      businesses: op ? operating.business_buck : 0n,
      pending_savings: op ? operating.pending_savings_buck : 0n,
    }),
  };
}
