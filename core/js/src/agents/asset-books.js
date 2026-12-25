// What firms own. Buildings, equipment and stock wear out and are renewed
// from sales, paid to the firms that make them. A share is insured for
// BUCKs, and so is everything bought with new BUCKs. Output a person follows
// firms' assets a person and progress in methods. See growth_economy.py,
// which uses the same proportions.
import { buyFromEachOther, excess, min, settleDifferences } from "./amounts.js";
import { RECOVERY } from "./firm-turnover.js";
import { PREMIUM_RATE_BP, UTILIZATION_BP } from "./issue-principal.js";

const RAW = 1_000_000n, YEAR = 365;
const STEP_DAYS = 7, MIN_LOT = 1_000n * RAW;
const PPM = 1_000_000n;
const ppm = (x) => BigInt(Math.round(x * 1e6));

/** Share of a firm's assets, and wear a year. Stock is replaced as it sells. */
export const KINDS = { buildings: { share: .5, wear: .04 }, equipment: { share: .35, wear: .15 }, stock: { share: .15, wear: 0 } };
export const FIRM_WEAR = Object.values(KINDS).reduce((sum, { share, wear }) => sum + share * wear, 0);
export const ASSET_YEARS = 1.3;               // firms' assets over yearly wages, in both currencies
export const CAPITAL_SHARE = .3;              // output's response to assets a person
const BORROW = .95, MOST_OWED = .8, RISK = .09;
const BUILD_YEARS = 2;                        // time firms take to close the gap to the assets they want
export const WAGE_SHARE_PCT = 65n;                   // of a new asset's price that its makers pay out as wages

/** Output a person against the opening, in ppm. */
export const outputPpm = (assetsPerPerson, methods = 1) => ppm(assetsPerPerson ** CAPITAL_SHARE * methods);

/** Assets a person, against the opening, at which the last asset bought earns its
 *  wear, the insurance on the BUCKs that fund it, and `returnPct` on the part
 *  owners fund themselves. A higher K leaves less for owners to fund. */
export function wantedAssets({ k, returnPct, methods = 1 }) {
  const issued = k * Number(UTILIZATION_BP) / 10_000;
  const cost = FIRM_WEAR + issued * Number(PREMIUM_RATE_BP) / 10_000 + (1 - issued) * returnPct / 100;
  return (CAPITAL_SHARE * methods / (ASSET_YEARS * cost)) ** (1 / (1 - CAPITAL_SHARE));
}

/** The part of a firm's new assets that new BUCKs pay for: only loans K covers
 *  whole. Loans run evenly up to 80% of an asset. Shares pay for the rest. */
export function lentShare(k) {
  const limit = Math.min(1, k * Number(UTILIZATION_BP) / 10_000);
  return BORROW * Math.min(1, limit / MOST_OWED) * Math.min(limit, MOST_OWED) / 2;
}

/** The same as `wantedAssets`, when a project must earn the yield and 9% for its
 *  risk. BUCKs save the yield on what they fund, and earn 2% relief. */
export function assetsWorthTheYield({ k, rate, methods = 1 }) {
  const cost = FIRM_WEAR + Math.max(.02, rate + RISK - lentShare(k) * (rate + .02 - Number(PREMIUM_RATE_BP) / 10_000));
  return (CAPITAL_SHARE * methods / (ASSET_YEARS * cost)) ** (1 / (1 - CAPITAL_SHARE));
}

export class AssetBooks {
  /** Whole percentages. `insuredPct` of ordinary assets, `renewalPct` of wear
   *  made good, `investPct` of the book bought with new BUCKs a year, and
   *  `technologyPct` progress a year. With `returnPct`, what owners need to
   *  earn on their own money, firms instead buy the assets that pay at today's K. */
  constructor({ insuredPct, renewalPct, investPct, technologyPct, returnPct = 0 }) {
    Object.assign(this, { insuredPct, renewalPct, investPct, technologyPct, returnPct, rows: null, methods: 1, output: PPM });
    this.book = { asset_worn_buck: 0n, asset_renewed_buck: 0n, asset_bought_buck: 0n, asset_wages_buck: 0n, asset_own_buck: 0n, asset_arrived_buck: 0n };
  }

  open(economy) {
    this.rows = new Map(economy.businesses.map((firm) => [firm, { value: this.fair(economy, firm), funded: 0n, worn: 0n, sold: 0n, ownThisWeek: 0n }]));
    this.citizens = economy.citizens;
    this.perPersonPpm = PPM;
  }

  /** What a firm of its size owns when assets a person are at their opening level. */
  fair(economy, firm) { return economy.openingYearlyWages(firm) * ppm(ASSET_YEARS) / PPM; }

  insured(firm) {
    const { value, funded } = this.rows.get(firm);
    return funded + (value - funded) * BigInt(this.insuredPct) / 100n;
  }

  /** Progress and assets a person set what a citizen earns from today on. */
  mark(economy) {
    if (!this.rows) this.open(economy);
    // Newcomers' employers bring the assets a founder's had.
    if (economy.citizens > this.citizens) {
      for (const [firm, row] of this.rows) {
        const arrived = this.fair(economy, firm) * BigInt(economy.citizens - this.citizens) / BigInt(economy.citizens);
        row.value += arrived;
        this.book.asset_arrived_buck += arrived;
      }
      this.citizens = economy.citizens;
    }
    const fair = economy.businesses.reduce((sum, firm) => sum + this.fair(economy, firm), 0n);
    const value = [...this.rows.values()].reduce((sum, row) => sum + row.value, 0n);
    this.perPersonPpm = fair ? value * PPM / fair : PPM;
    this.methods *= (1 + this.technologyPct / 100) ** (1 / YEAR);
    this.skill = this.methods * (economy.profits?.productivity(economy) ?? 1);      // and how good the firms still open are
    this.output = outputPpm(Number(this.perPersonPpm) / 1e6, this.skill);
  }

  /** A share of a firm's assets changes hands because their firm closed. What
   *  other firms can use stays on the books, and the rest is scrapped. */
  close(firm, share) {
    const row = this.rows.get(firm), assets = row.value * ppm(share) / PPM, scrapped = assets - assets * ppm(RECOVERY) / PPM;
    row.funded -= row.value > 0n ? row.funded * scrapped / row.value : 0n;
    row.value -= scrapped;
    return { assets, scrapped };
  }

  yearlyWear(firm) { return this.rows.get(firm).value * ppm(FIRM_WEAR) / PPM; }

  /** Weekly wear, renewal in both currencies, and new assets. Firms buy from
   *  each other in proportion to size, and pay only the difference. */
  async step(world, economy, elapsed, fair) {
    if (!elapsed || elapsed % STEP_DAYS) return;
    const settlements = economy.dailySettlements(), firms = economy.businesses, sizes = firms.map((firm) => firm.capitalBp);
    const chooses = this.returnPct || economy.market;
    this.k = chooses ? Number(await world.session.call(world.kctrl, "currentBuckK")) / 1e18 : null;
    this.wanted = economy.market ? assetsWorthTheYield({ methods: this.skill, rate: economy.market.rate, k: this.k })
      : this.returnPct ? wantedAssets({ methods: this.skill, returnPct: this.returnPct, k: this.k }) : null;
    this.wagesPaid = 0n;
    const worn = firms.map((firm) => this.rows.get(firm).value * ppm(FIRM_WEAR * STEP_DAYS / YEAR) / PPM);
    const dollarWages = economy.usdcFlows?.frame().firms ?? [];
    const wanted = worn.map((amount, i) => {
      // A firm behind on wages buys nothing, and one losing money buys less.
      if (firms[i].wageArrears > 0n || BigInt(dollarWages[i]?.payroll_arrears_usdc ?? 0) > 0n) return 0n;
      const plan = amount * BigInt(this.renewalPct) / 100n;
      return economy.profits ? min(plan, economy.profits.renewal(firms[i], amount)) : plan;
    });
    const inBuck = wanted.map((amount) => amount * BigInt(economy.adoptionBp) / 10_000n);
    const dollars = wanted.map((amount, i) => (amount - inBuck[i]) * fair.num / fair.den);
    const buck = buyFromEachOther(inBuck, await Promise.all(firms.map((firm, i) => this.spare(world, economy, firm, settlements[i]))), sizes);
    const usdc = buyFromEachOther(dollars, await Promise.all(firms.map(async (firm) => {
      const cash = await economy.balance(world, firm.wallet, world.usdc);
      return excess(cash, economy.protectedCash(firm.wallet, cash));
    })), sizes);
    for (const [from, to, amount] of settleDifferences(buck)) {
      const sent = await economy.transfer(world, firms[from].wallet, firms[to].wallet, amount, "asset-renewal");
      if (sent !== amount) throw new Error("A firm could not settle its asset renewal");
    }
    for (const [from, to, amount] of settleDifferences(usdc)) {
      await world.netSettlementOps.payExact(firms[from].wallet.address, firms[to].wallet.address, amount);
    }
    for (const [i, firm] of firms.entries()) {
      const row = this.rows.get(firm);
      const renewed = min(wanted[i], buck.paid[i] + usdc.paid[i] * fair.den / fair.num + (dollars[i] === usdc.paid[i] ? 1n : 0n));
      // Renewal keeps BUCK-funded assets insured. What is left to wear takes a share of both.
      const lost = worn[i] - renewed;
      row.funded -= row.value > 0n ? row.funded * lost / row.value : 0n;
      row.value -= lost;
      row.worn += worn[i];
      row.sold += buck.sold[i] + usdc.sold[i] * fair.den / fair.num;
      row.ownThisWeek = 0n;
      this.book.asset_worn_buck += worn[i];
      this.book.asset_renewed_buck += renewed;
    }
    if (this.investPct || chooses) {
      for (const [i, firm] of firms.entries()) await this.invest(world, economy, firm, settlements[i]);
    }
  }

  /** BUCKs a firm holds beyond a week of bills. */
  async spare(world, economy, firm, { wage, invoice }) {
    const bills = firm.wageDue + firm.supplierArrears + (wage + invoice) * BigInt(STEP_DAYS);
    return excess(await economy.balance(world, firm.wallet), bills);
  }

  async invest(world, economy, firm, settlement) {
    const row = this.rows.get(firm), firms = economy.businesses;
    const wanted = this.wanted !== null
      ? excess(this.fair(economy, firm) * ppm(this.wanted) / PPM, row.value) * BigInt(STEP_DAYS) / BigInt(BUILD_YEARS * YEAR)
      : row.value * BigInt(this.investPct * STEP_DAYS) / BigInt(100 * YEAR);
    if (wanted < MIN_LOT) return;
    // Owners put in the part K leaves them, as far as profit allows.
    const share = this.k === null ? 0n : excess(PPM, ppm(this.k * Number(UTILIZATION_BP) / 10_000));
    if (economy.market) return this.investAtYield(world, economy, firm, wanted);
    const own = economy.profits ? min(wanted * share / PPM, economy.profits.own(firm), await this.spare(world, economy, firm, settlement)) : 0n;
    const drawn = await economy.firmCredit.draw(world, firm, this.insured(firm) + wanted - own, wanted - own);
    // Without the BUCKs a firm buys what its own money covers.
    const spend = drawn + own;
    if (spend < MIN_LOT) return;
    const wages = await economy.transfer(world, firm.wallet, economy.citizen, spend * WAGE_SHARE_PCT / 100n, "asset-wages");
    const materials = spend - spend * WAGE_SHARE_PCT / 100n, total = firms.reduce((sum, f) => sum + f.capitalBp, 0n);
    let bought = 0n;
    for (const maker of firms) {
      const part = materials * maker.capitalBp / total;
      const sent = maker === firm ? part : await economy.transfer(world, firm.wallet, maker.wallet, part, "asset-materials");
      this.rows.get(maker).sold += sent;
      bought += sent;
    }
    row.value += wages + bought;
    row.funded += excess(wages + bought, own);
    row.ownThisWeek = own;
    this.wagesPaid += wages;
    this.book.asset_wages_buck += wages;
    this.book.asset_bought_buck += wages + bought;
    this.book.asset_own_buck += own;
  }

  /** New BUCKs replace the loans a firm would need. Its dollar profit and then
   *  savers, who buy its shares, pay for the rest in dollars. */
  async investAtYield(world, economy, firm, wanted) {
    const row = this.rows.get(firm), firms = economy.businesses, fair = economy.fair, total = firms.reduce((sum, f) => sum + f.capitalBp, 0n);
    const drawn = await economy.firmCredit.draw(world, firm, this.insured(firm) + wanted, wanted * ppm(lentShare(this.k)) / PPM);
    const dollars = (wanted - drawn) * fair.num / fair.den, cash = await economy.balance(world, firm.wallet, world.usdc);
    const own = min(dollars, excess(cash, economy.protectedCash(firm.wallet, cash)), (economy.profits?.own(firm) ?? 0n) * fair.num / fair.den);
    const usdc = own + await economy.market.raise(world, economy, firm, dollars - own);
    const wages = await economy.transfer(world, firm.wallet, economy.citizen, drawn * WAGE_SHARE_PCT / 100n, "asset-wages");
    const [paid] = await economy.usdcFlows.distribute(world, [firm.wallet], economy.citizen, [usdc * WAGE_SHARE_PCT / 100n], [firms.indexOf(firm)]);
    let bought = 0n;
    for (const maker of firms) {
      const buck = excess(drawn, wages) * maker.capitalBp / total, dollar = excess(usdc, paid) * maker.capitalBp / total;
      let sold = maker === firm ? buck : await economy.transfer(world, firm.wallet, maker.wallet, buck, "asset-materials");
      if (maker !== firm && dollar) await world.netSettlementOps.payExact(firm.wallet.address, maker.wallet.address, dollar);
      sold += dollar * fair.den / fair.num;
      this.rows.get(maker).sold += sold;
      bought += sold;
    }
    const made = wages + paid * fair.den / fair.num, inDollars = usdc * fair.den / fair.num;
    row.value += made + bought;
    row.ownThisWeek = own * fair.den / fair.num;
    this.wagesPaid += wages;
    this.book.asset_wages_buck += made;
    this.book.asset_bought_buck += made + bought;
    this.book.asset_own_buck += inDollars;
  }

  frame() {
    const rows = [...this.rows.values()], sum = (key) => rows.reduce((total, row) => total + row[key], 0n);
    return { firm_assets_buck: String(sum("value")), firm_assets_funded_buck: String(sum("funded")),
      ...(this.wanted ? { assets_wanted_ppm: Number(ppm(this.wanted)) } : {}),
      ...(this.skill !== undefined ? { firm_skill_ppm: Number(ppm(this.skill)) } : {}),
      assets_a_person_ppm: Number(this.perPersonPpm), output_a_person_ppm: Number(this.output),
      ...Object.fromEntries(Object.entries(this.book).map(([key, value]) => [key, String(value)])) };
  }
}
