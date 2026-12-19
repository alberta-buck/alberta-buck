// Contract execution for the portable household. All money stays in its borrower or savings proxy.
import { encodeFunctionData, keccak256, toBytes } from "viem";
import { Q96, MIN_SQRT_RATIO, MAX_SQRT_RATIO } from "../v3.js";
import { MINT_MAX } from "../buckworld.js";
import { markNetBasketPositions } from "../basket.js";
import { openTrading } from "../market.js";
import { netHouseholdRepaymentOps } from "./net-repayment.js";
import { householdStatement } from "./household-statement.js";

const E6 = 1_000_000n, E18 = 10n ** 18n;
const min = (...xs) => xs.reduce((a, b) => a < b ? a : b);
const max = (a, b) => a > b ? a : b;
const units = (v) => BigInt(Math.floor(v * 1e6));
const whole = (v) => Number(v) / 1e6;
const SINK = "0x000000000000000000000000000000000000dEaD";
const DEPOSITED = keccak256(toBytes("Deposited(address,uint256,address,uint256,uint256,uint128)"));

export function installHouseholdOps(world) {
  const { session: s, buck, usdc, basket, kctrl, credit } = world;
  const exec = (proxy, contract, name, args, tag, expect = "ok") => s.send(proxy, "exec",
    [contract.address, encodeFunctionData({ abi: contract.abi, functionName: name, args })],
    { tag, gas: contract === basket ? world.basketGas ?? 5_000_000n : 5_000_000n, expect });
  const cash = (account) => s.call(usdc, "balanceOf", [world.holderAddress(account)]);
  const reserves = async (pool, input) => {
    const [L, slot, t0] = await Promise.all([s.call(pool, "liquidity"), s.call(pool, "slot0"), s.call(pool, "token0")]);
    const r0 = L * Q96 / slot[0], r1 = L * slot[0] / Q96;
    return input.address.toLowerCase() === t0.toLowerCase() ? [r0, r1] : [r1, r0];
  };
  const swap = async (account, pool, input, output, amount, recipient, tag) => {
    if (amount <= 0n) return { got: 0n, spent: 0n };
    const proxy = await world.proxyFor(account);
    const [t0, t1] = await Promise.all([s.call(pool, "token0"), s.call(pool, "token1")]);
    const zero = input.address.toLowerCase() === t0.toLowerCase();
    const outputView = output.address === buck.address ? "signedBalanceOf" : "balanceOf";
    const before = await s.call(output, outputView, [recipient]);
    const available = await s.call(input, "balanceOf", [proxy.address]);
    const inputView = input.address === buck.address ? "signedBalanceOf" : "balanceOf";
    const inputBefore = await s.call(input, inputView, [proxy.address]);
    amount = min(amount, available);
    await s.send(proxy, "swap", [pool.address, recipient, zero, amount,
      zero ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n, t0, t1], { tag, gas: 3_000_000n });
    return { got: (await s.call(output, outputView, [recipient])) - before,
      spent: inputBefore - (await s.call(input, inputView, [proxy.address])) };
  };
  const pay = async (account, amount, tag = "household:pay") => {
    amount = min(amount, await cash(account));
    if (amount > 0n) await exec(await world.proxyFor(account), usdc, "transfer", [SINK, amount], tag);
    return amount;
  };
  const read = async (account) => {
    const cs = await world.creditState(account), [ru, rb] = await reserves(world.poolUB, usdc);
    if (world.accounting === "net") {
      const [k, bv, spot] = await Promise.all([world.K(), world.bvib(), world.spotUB()]);
      return { ...cs, k: Number(k) / 1e18, ru: whole(ru), rb: whole(rb),
        fee: world.fees.ub / 1e6, basket_usd: Number(bv) / 1e18 * whole(spot), spot: whole(spot),
        cash: await cash(account) };
    }
    const [k, bv, spot, signed] = await Promise.all([world.K(), world.bvib(), world.spotUB(),
      s.call(buck, "signedBalanceOf", [world.holderAddress(account)])]);
    let deposit = 0n;
    for (const tid of world._credits.get(account.address) ?? []) deposit += await s.call(buck, "mintsPrincipal", [tid]);
    let insuranceAge = 0n;
    if (deposit) {
      const [raw, fee] = await Promise.all([s.call(buck, "rawBalanceOf", [world.poolAcct]),
        s.call(buck, "feeOwing", [world.poolAcct])]);
      insuranceAge = raw ? min(deposit, fee * deposit / raw) : deposit;
    }
    return { ...cs, signed, deposit, insuranceAge, k: Number(k) / 1e18, ru: whole(ru), rb: whole(rb),
      fee: world.fees.ub / 1e6, basket_usd: Number(bv) / 1e18 * whole(spot), spot: whole(spot),
      cash: await cash(account) };
  };
  const buy = (account, budget) => swap(account, world.poolUB, usdc, buck, budget,
    world.holderAddress(account), "household:buy");

  const issue = async (account, state, verdict, buffer, premiumBp, { sell = true } = {}) => {
    const out = { sold: 0n, got: 0n, premium: 0n, gateSpent: 0n, gateGot: 0n, reason: "hold" };
    const fixed = units(-verdict.parts.fixed), penalty = units(-verdict.parts.penalty);
    const available = await cash(account);
    if (available < buffer + fixed + penalty) return { ...out, reason: "cash-wait" };
    const want = units(verdict.buck), me = world.holderAddress(account);
    const k = await world.K(), unactivated = units(state.unactivated);
    const per = k - BigInt(premiumBp) * 10n * 10n ** 14n;
    const cap = per > 0n ? unactivated * per / E18 : 0n;
    const spendable = await s.call(buck, "balanceOf", [me]);
    const amount = min(max(0n, want - spendable) * 1002n / 1000n, cap);
    const proxy = await world.proxyFor(account);
    try {
      if (amount >= E6) {
        await s.send(kctrl, "compute", [], { tag: "household:gate", expect: "either" });
        const arg = amount * 100n >= cap * 99n ? MINT_MAX : amount;
        const [, principal] = await s.call(buck, "quoteMint", [arg, world._credits.get(account.address)]);
        const ff = await s.call(kctrl, "fundingFactor");
        const required = principal * ff / E18 * 1005n / 1000n;
        const short = max(0n, required - await s.call(buck, "balanceOf", [me]));
        if (short) {
          const [ru, rb] = (await reserves(world.poolUB, usdc)).map(Number);
          const target = Math.min(rb * .5, Number(short) * 1.01 + 1e6);
          const cost = BigInt(Math.floor(target * ru / ((rb - target) * (1 - world.fees.ub / 1e6)))) + 1n;
          const b = await buy(account, min(cost, max(0n, available - buffer - fixed - penalty)));
          out.gateSpent += b.spent; out.gateGot += b.got;
        }
        if (await s.call(buck, "balanceOf", [me]) < required) return { ...out, reason: "gate-wait" };
        const before = await s.call(buck, "signedBalanceOf", [me]);
        const receipt = await exec(proxy, buck, "mint", [arg], "household:activate", "either");
        if (receipt.status !== "success") return { ...out, reason: "mint-wait" };
        out.premium = max(0n, before - await s.call(buck, "signedBalanceOf", [me]));
      }
      const saleAmount = min(want, await s.call(buck, "balanceOf", [me]));
      // Borrowed to save: the BUCKs stay BUCKs, for the caller to deposit.
      if (!sell) return { ...out, kept: saleAmount, reason: saleAmount >= E6 ? "issued" : "hold" };
      const result = await swap(account, world.poolUB, buck, usdc, saleAmount, me, "household:issue");
      out.sold = result.spent; out.got = result.got; out.reason = "issued";
      return out;
    } catch (e) { return { ...out, reason: "error", error: String(e).slice(0, 200) }; }
  };

  const invest = async (agent, budget) => {
    const out = { spent: 0n };
    const { account, tokenIdx } = agent;
    agent.savings ??= await world.proxyFor({ address: `savings:${account.address}` });
    const saver = agent.savings, token = world.tokens[tokenIdx].erc20;
    let held = await s.call(token, "balanceOf", [saver.address]);
    try {
      if (held === 0n && budget > E6) {
        const [ru] = await reserves(world.tokens[tokenIdx].poolUsdc, usdc);
        const spend = min(budget, max(0n, await cash(account) - agent.buffer),
          BigInt(Math.floor(Number(ru) * agent.p.max_impact_bp / 20000)));
        if (spend > E6) {
          const r = await swap(account, world.tokens[tokenIdx].poolUsdc, usdc, token, spend,
            saver.address, "household:invest-acquire");
          out.spent = r.spent;
          held = await s.call(token, "balanceOf", [saver.address]);
        }
      }
      if (!held) return out;
      await exec(saver, token, "approve", [basket.address, held], "household:invest-approve");
      const receipt = await exec(saver, basket, "depositToken", [token.address, held, 0n], "household:deposit", "either");
      if (receipt.status !== "success") return { ...out, error: "deposit refused; TOKEN remains in savings" };
      // Receipt id is the second indexed argument of Deposited(address,uint256,...).
      const log = receipt.logs.find((l) => l.address.toLowerCase() === basket.address.toLowerCase()
        && l.topics[0] === DEPOSITED);
      if (!log) throw new Error("deposit receipt event missing");
      const rid = BigInt(log.topics[2]);
      const dep = await s.call(basket, "deposits", [rid]);
      const shares = world.basketKind === "machine" ? (await s.call(basket, "holdings", [rid]))[0] : 0n;
      world.receipts += 1;
      return { ...out, rid, principal: dep[0], shares };
    } catch (e) { return { ...out, error: String(e).slice(0, 200) }; }
  };
  const mark = async (agent) => {
    if (world.accounting === "net") return netMark(agent);
    const st = await read(agent.account);
    const basketMark = world.basketKind === "machine" && agent.shares
      ? agent.shares * (await s.call(basket, "sharePrice")) / E18 : agent.basketPrincipal;
    let pending = 0n, savedBucks = 0n;
    if (agent.savings) {
      const held = await s.call(world.tokens[agent.tokenIdx].erc20, "balanceOf", [agent.savings.address]);
      const [ru, rt] = await reserves(world.tokens[agent.tokenIdx].poolUsdc, usdc);
      pending = rt ? held * ru / rt : 0n;
      savedBucks = await s.call(buck, "balanceOf", [agent.savings.address]);   // waiting to be deposited
    }
    const wallet = agent.wallet ? await s.call(buck, "balanceOf", [agent.wallet.address]) : 0n;
    return { ...st, basketMark, pending, wallet, nw: st.cash + pending - agent.mortgage - agent.livingArrears
      - agent.premiumArrears + BigInt(Math.trunc(Number(basketMark + st.deposit - st.insuranceAge - st.drawn
        + min(st.jub, st.drawn) + max(0n, st.signed) + savedBucks + wallet) * st.spot)) };
  };
  // The same book as Python net_snapshot.household_mark. Every read is
  // pinned; financial amounts stay integers through the final USD division.
  // Reference spot marks exclude exit costs, and relief remains a guarded
  // last-publication claim rather than immediately spendable money.
  const netMark = async (agent) => {
    const Q = 10n ** 36n, blockNumber = (await s.client.getBlock()).number;
    const at = (c, functionName, args = []) => s.client.readContract({
      address: c.address, abi: c.abi, functionName, args, blockNumber });
    const owner = world.holderAddress(agent.account);
    // A refused relief quote is recorded as unavailable and left out of net worth, never a zero.
    const book = await world.netCreditOps.markHousehold(owner,
      world._credits.get(agent.account.address) ?? [], { blockNumber, tolerateUnavailableRelief: true });
    const relief = book.reliefScaled ?? 0n;
    const accounts = [owner, ...[agent.savings, agent.wallet].filter(Boolean).map((p) => p.address)];
    if (new Set(accounts.map((a) => a.toLowerCase())).size !== accounts.length) {
      throw new Error("household custody accounts must be distinct");
    }
    const cashValues = [], buckValues = [];
    for (const account of accounts) {
      if (await at(world.reg, "isCarrying", [account]) || !await at(world.reg, "isVerified", [account])) {
        throw new Error("household custody must be verified and non-Carrying");
      }
      cashValues.push(await at(usdc, "balanceOf", [account]));
      buckValues.push(await at(buck, "netBalanceScaled", [account]));
    }
    const priceRatio = async (pool, token) => {
      const t0 = (await at(pool, "token0")).toLowerCase(), t1 = (await at(pool, "token1")).toLowerCase();
      const asset = token.address.toLowerCase(), usd = usdc.address.toLowerCase();
      if (!(t0 === asset && t1 === usd || t1 === asset && t0 === usd)) {
        throw new Error("household mark requires a canonical settlement pair");
      }
      const [sqrt] = await at(pool, "slot0");
      if (sqrt <= 0n || !await at(pool, "liquidity")) throw new Error("household mark price unavailable");
      return t0 === asset ? [sqrt * sqrt, 1n << 192n] : [1n << 192n, sqrt * sqrt];
    };
    let pending = 0n;
    for (const token of world.tokens) {
      let amount = 0n;
      for (const account of accounts) amount += await at(token.erc20, "balanceOf", [account]);
      if (amount) {
        const [num, den] = await priceRatio(token.poolUsdc, token.erc20);
        pending += amount * num / den;
      }
    }
    // The BUCK's bid and ask (Python net_snapshot.buck_bid_ask): the price book's while fresh, else
    // the dollar pool's spot and carry; raw USDC per raw net BUCK.
    const priceBook = world.machine?.parity;
    let bid = null, ask = null;
    if (priceBook && await at(priceBook, "fresh")) {
      const one = 10n ** BigInt(await at(buck, "decimals")), b = await at(priceBook, "buckBid");
      if (b) [bid, ask] = [[b, one], [await at(priceBook, "buckAsk"), one]];
    }
    if (!bid) {
      const spot = await priceRatio(world.poolUB, buck), [gross, net] = await at(buck, "accountBalancesScaled", [world.poolUB.address]);
      [bid, ask] = [spot, net && gross !== net ? [spot[0] * gross, spot[1] * net] : spot];
    }
    const receiptOwner = agent.savings?.address ?? owner;
    const positions = await markNetBasketPositions(s, basket, buck, receiptOwner, agent.receipts, { blockNumber });
    const cashTotal = cashValues.reduce((sum, v) => sum + v, 0n);
    const heldScaled = buckValues.reduce((sum, v) => sum + v, 0n);
    const scaled = heldScaled + positions.mark * Q + book.premiumNetScaled
      - book.state.issued * Q + relief;
    // Owner, 2026-11-15: worth what retiring it now fetches. The BUCK (cash, receipts, premium,
    // relief) first retires the BUCK debt at par; a surplus sells at the bid, a shortfall is bought
    // at the ask. BigInt division truncates toward zero, as Python's _tdiv.
    const [num, den] = scaled >= 0n ? bid : ask;
    const value = (amount) => amount * num / (Q * den);
    const usd = cashTotal + pending + (agent.usdFund ?? 0n) - agent.mortgage - agent.livingArrears - agent.premiumArrears;
    const [n2, d2] = usd >= 0n ? ask : bid;
    const components = { held: value(heldScaled), basket: value(positions.mark * Q), premium: value(book.premiumNetScaled),
      relief: book.reliefScaled === null ? null : value(relief), buck_debt: value(book.state.issued * Q) };
    components.buck_rounding = value(scaled)
      - (components.held + components.basket + components.premium + (components.relief ?? 0n) - components.buck_debt);
    const statement = householdStatement(agent, cashTotal, pending, components, {
      relief_unavailable: book.reliefScaled === null, relief_limited: book.exceedsLiquidityLimit,
    });
    const primaryBuckUsd = value(buckValues[0]);
    return { blockNumber, cash: cashValues[0], auxCash: cashTotal - cashValues[0],
      held: buckValues[0] / Q, savedBucks: agent.savings ? buckValues[1] / Q : 0n,
      buckCash: { total: heldScaled / Q, primaryUsd: primaryBuckUsd, otherUsd: components.held - primaryBuckUsd },
      wallet: agent.wallet ? buckValues.at(-1) / Q : 0n,
      drawn: book.state.issued, limit: book.creditLimit, deposit: book.state.premiumNominal,
      premiumNet: book.premiumNetScaled / Q, insuranceAge: book.state.premiumNominal - book.premiumNetScaled / Q,
      jub: book.reliefScaled === null ? null : book.reliefScaled / Q, reliefScaled: book.reliefScaled,
      reliefUnavailable: book.reliefUnavailable,
      reliefLiquidityLimited: book.exceedsLiquidityLimit, availableReliefScaled: book.availableReliefScaled,
      basketBasis: positions.basis, basketMark: positions.mark, basketRoi: positions.roi,
      basketPositions: positions.positions,
      basketShares: positions.positions.reduce((sum, p) => sum + p.shares, 0n), basketReceipts: positions.positions.length,
      pending, nw: usd + value(scaled), nwBuck: scaled / Q + usd * d2 / n2, statement };
  };
  // The investor deposits the BUCKs it holds, halving the amount after a confirmed revert.
  // It makes at most four attempts and keeps the remainder for the next decision.
  const depositBuck = async (agent, savings = false) => {
    const proxy = savings ? agent.savings : await world.proxyFor(agent.account);
    const me = savings ? agent.savings.address : world.holderAddress(agent.account);
    let amount = await s.call(buck, "balanceOf", [me]), refusals = 0, receipt = null;
    for (let i = 0; i < 4 && amount > E6; i++, amount /= 2n) {
      await exec(proxy, buck, "approve", [basket.address, amount], "investor:approve");
      receipt = await exec(proxy, basket, "depositToken", [buck.address, amount, 0n], "investor:deposit", "either");
      if (receipt.status === "success") break;
      refusals += 1;
    }
    if (!receipt || receipt.status !== "success") return { refusals };
    const log = receipt.logs.find((l) => l.address.toLowerCase() === basket.address.toLowerCase()
      && l.topics[0] === DEPOSITED);
    if (!log) throw new Error("deposit receipt event missing");
    const rid = BigInt(log.topics[2]);
    const atReceipt = { blockNumber: receipt.blockNumber };
    const [principal, tokenPrincipal] = await s.call(basket, "deposits", [rid], atReceipt);
    const machine = world.basketKind === "machine";
    const shares = machine ? (await s.call(basket, "holdings", [rid], atReceipt))[0] : 0n;
    world.receipts += 1;
    // The machine records received BUCK as basis and reserves tokenPrincipal for constituents.
    return { rid, principal, amount: machine ? principal : tokenPrincipal, shares, refusals };
  };
  // Mirrors equilibrium_agents._impact_cap: the input that moves a constant-product pool at most `bp`.
  const impactCap = (reserve, bp) => bp <= 0 || reserve <= 0n ? 0n
    : BigInt(Math.trunc(Number(reserve) * (1 / Math.sqrt(1 - Math.min(.99, bp / 10000)) - 1)));
  const refreshReceipt = async (agent, rid) => {
    if (world.basketKind === "machine") {
      const [shares, principal] = await s.call(basket, "holdings", [rid]);
      agent.settleReceipt(rid, principal, shares);
    } else agent.settleReceipt(rid, (await s.call(basket, "deposits", [rid]))[0], 0n);
  };
  // The investor's exit: redeem every receipt, then sell what came back, a capped bite per decision.
  const withdraw = async (agent) => {
    const proxy = await world.proxyFor(agent.account), me = world.holderAddress(agent.account);
    const out = { usd: 0n, left: false, refused: false };
    for (const rid of [...agent.receipts]) {
      const r = await exec(proxy, basket, "redeem", [rid, 0n, 0n], "investor:redeem", "either");
      if (r.status !== "success") return { ...out, refused: true, left: true };
      await refreshReceipt(agent, rid);
    }
    const before = await cash(agent.account), bp = agent.p.max_impact_bp;
    const held = await s.call(buck, "balanceOf", [me]);
    if (held > E6) {
      // Leave half a BUCK: demurrage accrues between the read and the swap.
      const [, rb] = await reserves(world.poolUB, usdc), bite = min(held - E6 / 2n, max(E6, impactCap(rb, bp)));
      await swap(agent.account, world.poolUB, buck, usdc, bite, me, "investor:sell");
      out.left ||= held - bite > E6;
    }
    for (const t of world.tokens) {
      const amount = await s.call(t.erc20, "balanceOf", [me]);
      if (amount <= 0n) continue;
      const [, rt] = await reserves(t.poolUsdc, usdc), bite = min(amount, max(1n, impactCap(rt, bp)));
      await swap(agent.account, t.poolUsdc, t.erc20, usdc, bite, me, "investor:sell");
      out.left ||= bite < amount;
    }
    out.usd = await cash(agent.account) - before;
    return out;
  };
  // A credit household redeems one savings receipt and repays its lien with the BUCKs that come back.
  const redeemToRetire = async (agent, rid) => {
    const me = world.holderAddress(agent.account), saver = agent.savings;
    const drawn = -(await s.call(buck, "signedBalanceOf", [me]));
    if (drawn <= E6) return {};
    const before = await s.call(buck, "balanceOf", [saver.address]);
    const r = await exec(saver, basket, "redeem", [rid, 0n, 0n], "household:redeem", "either");
    if (r.status !== "success") return { refused: true };
    await refreshReceipt(agent, rid);
    const held = await s.call(buck, "balanceOf", [saver.address]);
    const repaid = min(max(0n, held - before), drawn, max(0n, held - E6 / 2n));
    if (repaid > 0n) await exec(saver, buck, "transfer", [me, repaid], "household:repay");
    return { redeemed: true, repaid };
  };
  // One day of a divesting household (credit_households._divest): redeem its savings receipts and move
  // their BUCKs to the lien; buy back the rest of the lien a capped bite; then release the coverage and
  // sell what is held. `done` when nothing is left.
  const divest = async (agent) => {
    const proxy = await world.proxyFor(agent.account), me = world.holderAddress(agent.account);
    const out = { bought: 0n, refused: false, done: false }, bp = agent.p.max_impact_bp;
    const saver = agent.savings;
    let pending = false;
    if (saver) {
      for (const rid of [...agent.receipts]) {
        const r = await exec(saver, basket, "redeem", [rid, 0n, 0n], "household:redeem", "either");
        if (r.status !== "success") { out.refused = true; break; }
        await refreshReceipt(agent, rid);
      }
      const held = await s.call(buck, "balanceOf", [saver.address]);
      // Leave half a BUCK for demurrage between the balance read and the mined transaction.
      if (held > E6) await exec(saver, buck, "transfer", [me, held - E6 / 2n], "household:repay");
      for (const t of world.tokens) {
        const amount = await s.call(t.erc20, "balanceOf", [saver.address]);
        if (amount > 0n) {
          const [ru, rt] = await reserves(t.poolUsdc, usdc);
          if (amount * ru / rt <= E6) continue;  // at most one dollar's TOKEN dust per constituent
          const bite = min(amount, max(1n, impactCap(rt, bp)));
          await swap({ address: `savings:${agent.account.address}` }, t.poolUsdc, t.erc20, usdc,
            bite, me, "household:sell");
          pending ||= bite < amount;
        }
      }
    }
    if (agent.receipts.length || pending) return out;
    agent.exitStage = "repay-lien";
    const drawn = -(await s.call(buck, "signedBalanceOf", [me]));
    if (agent.mortgage || drawn > 0n) {
      const available = await cash(agent.account);
      if (available <= 0n) { agent.exitShort = true; agent.exitStage = "cash-shortfall"; return out; }
      const [ru, rb] = await reserves(world.poolUB, usdc), want = min(drawn + max(E6 / 100n, drawn / 100n), rb / 2n);
      const cost = BigInt(Math.floor(Number(want) * Number(ru) / (Number(rb - want) * (1 - world.fees.ub / 1e6)))) + 1n;
      const r = await buy(agent.account, min(cost, impactCap(ru, bp)));
      return { ...out, bought: r.got };
    }
    if (!agent.released) {
      agent.exitStage = "release-coverage";
      if (!await releaseCoverage(agent, proxy)) return out;
    }
    agent.exitStage = "sell-owned-buck";
    const held = await s.call(buck, "signedBalanceOf", [me]); // unused credit is not the seller's cash
    if (held < 0n) return out;
    if (held > E6) {
      const [, rb] = await reserves(world.poolUB, usdc), bite = min(held - E6 / 2n, max(E6, impactCap(rb, bp)));
      await swap(agent.account, world.poolUB, buck, usdc, bite, me, "household:sell");
      if (held - bite > E6) return out;
    }
    return { ...out, done: true };
  };
  const releaseCoverage = async (agent, proxy) => {
    const ids = world._credits.get(agent.account.address) ?? [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await s.send(kctrl, "compute", [], { tag: "household:release-quote" });
      const k = await world.K(), slices = await s.call(credit, "batchCreditInfo", [ids]);
      let amount = 0n;
      for (let i = 0; i < ids.length; i++) {
        const c = slices[i], used = min(c.activatedValue, await s.call(buck, "mintsBacked", [ids[i]]));
        const deposit = await s.call(buck, "mintsPrincipal", [ids[i]]);
        if (used && c.depreciatedFace && Number(c.premiumRate) * 10 < 10000)
          amount += max(0n, used * c.depreciatedFace / c.faceValue * k / E18 - deposit);
      }
      if (!amount) break;
      try {
        await s.call(buck, "quoteBurn", [amount, ids]);
        const r = await exec(proxy, buck, "burn", [amount, ids], "household:release", "either");
        if (r.status !== "success") throw new Error(s.lastRevertReason || "coverage release reverted");
      } catch (e) {
        if (!String(e).includes("InsufficientCoverage")) throw e;
        agent.exitRetries += 1;
        continue;
      }
      break;
    }
    let released = true;
    for (const tid of ids) {
      if ((await s.call(credit, "creditInfo", [tid]))[1] !== 0n
          || await s.call(buck, "mintsBacked", [tid]) !== 0n
          || await s.call(buck, "mintsPrincipal", [tid]) !== 0n) released = false;
    }
    agent.released = released;
    return agent.released;
  };
  // Save in BUCK deposits (credit_households._save_or_pay_down): spare dollars buy BUCKs delivered to
  // the savings account (never the borrower's, where they would repay the lien), or `kept` borrowed
  // BUCKs move there; then every BUCK in savings is deposited.
  const saveBucks = async (agent, budget, kept = 0n) => {
    agent.savings ??= await world.proxyFor({ address: `savings:${agent.account.address}` });
    const out = { spent: 0n, got: 0n };
    if (kept > 0n) {
      await exec(await world.proxyFor(agent.account), buck, "transfer", [agent.savings.address, kept], "household:to-savings");
    }
    if (budget > E6) {
      const [ru] = await reserves(world.poolUB, usdc);
      const r = await swap(agent.account, world.poolUB, usdc, buck, min(budget, impactCap(ru, agent.p.max_impact_bp)),
        agent.savings.address, "household:save");
      out.spent = r.spent; out.got = r.got;
    }
    return { ...out, deposit: await depositBuck(agent, true) };
  };
  // The household's BUCK working balance, in a wallet apart from its lien (credit_households._tend_wallet):
  // buy the shortfall below 95% of `target` with dollars, sell the excess above 110%, a capped bite.
  const walletOf = async (agent) => agent.wallet ??= await world.proxyFor({ address: `wallet:${agent.account.address}` });
  const tendWallet = async (agent, target) => {
    const wallet = await walletOf(agent), out = { spent: 0n, got: 0n };
    const held = await s.call(buck, "balanceOf", [wallet.address]), bp = agent.p.max_impact_bp;
    const [ru, rb] = await reserves(world.poolUB, usdc), fee = world.fees.ub / 1e6;
    if (held < target * 95n / 100n) {
      const want = min(target - held, rb / 2n);
      const cost = BigInt(Math.floor(Number(want) * Number(ru) / (Number(rb - want) * (1 - fee)))) + 1n;
      const spend = min(await cash(agent.account), cost, impactCap(ru, bp));
      if (spend > E6) return swap(agent.account, world.poolUB, usdc, buck, spend, wallet.address, "household:wallet");
    } else if (held > target * 110n / 100n) {
      const bite = min(held - target, impactCap(rb, bp));
      if (bite > E6) {
        await exec(wallet, buck, "transfer", [world.holderAddress(agent.account), bite], "household:wallet-out");
        await swap(agent.account, world.poolUB, buck, usdc, bite, world.holderAddress(agent.account), "household:wallet-sell");
      }
    }
    return out;
  };
  const emptyWallet = async (agent) => {
    if (!agent.wallet) return;
    const held = await s.call(buck, "balanceOf", [agent.wallet.address]);
    if (held > E6) await exec(agent.wallet, buck, "transfer", [world.holderAddress(agent.account), held - E6 / 2n],
      "household:wallet-out");
  };
  world.households = { cash, pay, read, buy, issue, invest, mark, reserves, depositBuck, withdraw, redeemToRetire,
                       divest, saveBucks, tendWallet, emptyWallet, swap, impactCap };
  if (world.accounting === "net") {
    // Reuse receipt recovery and selected-NFT repayment rather than another
    // primary-world implementation. Preserve the price-bearing read above.
    Object.assign(world.households, netHouseholdRepaymentOps(world, world.netMarket, {
      facilityIds: (account) => world._credits.get(account.address) ?? [],
      ownerFor: (account) => ({ address: world.holderAddress(account) }), creditOps: world.netCreditOps,
    }), { read, openTrading: (account) => openTrading(world, world.netMarket,
      { address: world.holderAddress(account) }) });
  }
  return world;
}
