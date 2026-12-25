// What firms own. Buildings, equipment and stock wear out and are renewed
// from sales, paid to the firm that supplies them. A share is insured for
// BUCKs, and so is everything bought with new BUCKs. Output a person follows
// firms' assets a person and progress in methods. See growth_economy.py,
// which uses the same proportions.
const RAW = 1_000_000n, YEAR = 365;
const STEP_DAYS = 7, MIN_LOT = 1_000n * RAW;
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const excess = (a, b) => a > b ? a - b : 0n;
const PPM = 1_000_000n;
const ppm = (x) => BigInt(Math.round(x * 1e6));

/** Share of a firm's assets, and wear a year. Stock is replaced as it sells. */
export const KINDS = { buildings: { share: .5, wear: .04 }, equipment: { share: .35, wear: .15 }, stock: { share: .15, wear: 0 } };
export const FIRM_WEAR = Object.values(KINDS).reduce((sum, { share, wear }) => sum + share * wear, 0);
export const ASSET_YEARS = 1.3;               // firms' assets over yearly wages, in both currencies
export const CAPITAL_SHARE = .3;              // output's response to assets a person
const WAGE_SHARE_PCT = 65n;                   // of a new asset's price that its makers pay out as wages

/** Output a person against the opening, in ppm. */
export const outputPpm = (assetsPerPerson, methods = 1) => ppm(assetsPerPerson ** CAPITAL_SHARE * methods);

export class AssetBooks {
  /** Whole percentages. `insuredPct` of ordinary assets, `renewalPct` of wear
   *  made good, `investPct` of the book bought with new BUCKs a year, and
   *  `technologyPct` progress a year. */
  constructor({ insuredPct, renewalPct, investPct, technologyPct }) {
    Object.assign(this, { insuredPct, renewalPct, investPct, technologyPct, rows: null, methods: 1, output: PPM });
    this.book = { asset_worn_buck: 0n, asset_renewed_buck: 0n, asset_bought_buck: 0n, asset_wages_buck: 0n, asset_arrived_buck: 0n };
  }

  open(economy) {
    this.rows = new Map(economy.businesses.map((firm) => [firm, { value: this.fair(economy, firm), funded: 0n }]));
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
    this.output = outputPpm(Number(this.perPersonPpm) / 1e6, this.methods);
  }

  /** Weekly wear, renewal in both currencies, and new assets bought with new BUCKs. */
  async step(world, economy, elapsed, fair) {
    if (!elapsed || elapsed % STEP_DAYS) return;
    const settlements = economy.dailySettlements(), firms = economy.businesses;
    for (const [i, firm] of firms.entries()) {
      const row = this.rows.get(firm), vendor = firms[(i + 1) % firms.length].wallet;
      const worn = row.value * ppm(FIRM_WEAR * STEP_DAYS / YEAR) / PPM;
      const { wage, invoice } = settlements[i];
      const bills = firm.wageDue + firm.supplierArrears + (wage + invoice) * BigInt(STEP_DAYS);
      const wanted = worn * BigInt(this.renewalPct) / 100n;
      const inBuck = wanted * BigInt(economy.adoptionBp) / 10_000n;
      const paidBuck = await economy.transfer(world, firm.wallet, vendor,
        min(inBuck, excess(await economy.balance(world, firm.wallet), bills)), "asset-renewal");
      const dollars = (wanted - inBuck) * fair.num / fair.den;
      const cash = await economy.balance(world, firm.wallet, world.usdc);
      const paidUsdc = min(dollars, excess(cash, economy.protectedCash(firm.wallet, cash)));
      if (paidUsdc > 0n) await world.netSettlementOps.payExact(firm.wallet.address, vendor.address, paidUsdc);
      const renewed = min(wanted, paidBuck + paidUsdc * fair.den / fair.num);
      // Renewal keeps BUCK-funded assets insured. What is left to wear takes a share of both.
      const lost = worn - renewed;
      row.funded -= row.value > 0n ? row.funded * lost / row.value : 0n;
      row.value -= lost;
      this.book.asset_worn_buck += worn;
      this.book.asset_renewed_buck += renewed;
      if (this.investPct) await this.invest(world, economy, firm, vendor, row);
    }
  }

  async invest(world, economy, firm, vendor, row) {
    const wanted = row.value * BigInt(this.investPct * STEP_DAYS) / BigInt(100 * YEAR);
    if (wanted < MIN_LOT) return;
    const drawn = await economy.firmCredit.draw(world, firm, this.insured(firm) + wanted, wanted);
    if (!drawn) return;
    const wages = await economy.transfer(world, firm.wallet, economy.citizen, drawn * WAGE_SHARE_PCT / 100n, "asset-wages");
    const materials = await economy.transfer(world, firm.wallet, vendor, drawn - drawn * WAGE_SHARE_PCT / 100n, "asset-materials");
    row.value += wages + materials;
    row.funded += wages + materials;
    this.book.asset_wages_buck += wages;
    this.book.asset_bought_buck += wages + materials;
  }

  frame() {
    const rows = [...this.rows.values()], sum = (key) => rows.reduce((total, row) => total + row[key], 0n);
    return { firm_assets_buck: String(sum("value")), firm_assets_funded_buck: String(sum("funded")),
      assets_a_person_ppm: Number(this.perPersonPpm), output_a_person_ppm: Number(this.output),
      ...Object.fromEntries(Object.entries(this.book).map(([key, value]) => [key, String(value)])) };
  }
}
