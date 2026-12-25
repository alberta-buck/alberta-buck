import { parseAbi } from "viem";

const receiptAbi = parseAbi([
  "function nextId() view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
]);

// Classify the NFT's current owner, including a household's ordinary proxies.
// The opening TOKEN depositor and the market-making SimLP are different wallets.
function ownerGroups(sim) {
  const { world: w, operatingEconomy: op } = sim;
  const owners = new Map();
  const register = (group, address) => {
    if (!address) return;
    const key = address.toLowerCase();
    if (owners.has(key) && owners.get(key) !== group) throw new Error("Ambiguous receipt owner");
    owners.set(key, group);
  };
  register("deployer", w.session.account.address);
  register("deployer", sim.depositor?.proxy?.address);
  register("simlp", w.simlp.address);
  register("jubilee_fund", w.net.fund.address);
  register("desk", w.machine.desk?.address);
  register("insurer", w.poolAcct);
  register("insurer", w.operator.account.address);
  register("shock", w._proxies.get(sim.shock.account.address)?.address);
  register("opening_property", op?.matureOpening?.settlement?.issuer?.address);
  if (op) {
    for (const wallet of [op.savings, op.citizen, op.midTerm, op.projects?.wallet].filter(Boolean)) register("citizens", wallet.address);
    for (const firm of op.businesses) register("businesses", firm.wallet.address);
  }
  for (const member of sim.pop.members) {
    const role = ["debtor", "saver", "investor"].includes(member.p.role) ? member.p.role : "other";
    register(role, member.account.address);
    register(role, w.holderAddress(member.account));
    register(role, member.savings?.address);
    register(role, member.wallet?.address);
  }
  return owners;
}

// BuckBasketReceipt IDs start at one and never get reused. Skip permanently
// burned IDs, but re-read every live holding and owner after transfers or exits.
export function receiptReader() {
  let previous = null;
  return async (sim, sv, openingPositions) => {
    if (!sv) throw new Error("Missing basket totals");
    const { session, basket } = sim.world;
    const { number: blockNumber } = await session.client.getBlock();
    const read = (contract, name, args = []) => session.call(contract, name, args, { blockNumber });
    const address = await read(basket, "receipt");
    const nft = session.contractAt(receiptAbi, address);
    const next = await read(nft, "nextId");
    const cached = previous?.address === address && previous.next <= next && previous.block <= blockNumber;
    const ids = cached ? previous.ids.slice() : [];
    for (let id = cached ? previous.next : 1n; id < next; id++) ids.push(id);
    const owners = ownerGroups(sim);
    const live = [], shares = {}, receipts = {};
    let total = BigInt(sv.NT);
    for (let i = 0; i < ids.length; i += 32) {
      const results = await Promise.all(ids.slice(i, i + 32).map(async (id) => {
        const [held] = await read(basket, "holdings", [id]);
        if (held === 0n) return null;
        const owner = await read(nft, "ownerOf", [id]);
        return { id, held, group: owners.get(owner.toLowerCase()) ?? "other" };
      }));
      for (const result of results) {
        if (!result) continue;
        const { id, held, group } = result;
        live.push(id);
        total += held;
        if (openingPositions && group === "deployer") {
          // Ordinary Savings deposits one receipt per TOKEN, in constituent order.
          const symbol = sim.world.tokens[Number(id - 1n)]?.sym ?? "Other";
          openingPositions.push({ id: String(id), shares: String(held), symbol });
        }
        shares[group] = String(BigInt(shares[group] ?? 0) + held);
        receipts[group] = (receipts[group] ?? 0) + 1;
      }
    }
    if (total !== BigInt(sv.N)) {
      previous = null;
      throw new Error("Basket holdings plus treasury do not match total shares");
    }
    previous = { address, next, ids: live, block: blockNumber };
    shares.treasury = sv.NT;
    return { shares, receipts, totalShares: sv.N, equityBuck: sv.E };
  };
}
