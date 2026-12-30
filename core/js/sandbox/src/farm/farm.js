// One farm, twice: with the loans it has, and with BUCKs in their place. Both
// have the same land, sales, costs and living over the same five years of
// prices. K and the BUCK's price come from runs of the BUCK's contracts
// (paths.json). One farm is too small to move either.
export const RELIEF = .02;            // a year, off BUCKs outstanding
const USABLE = .95;                   // owners stop short of the limit K sets
const PREPAY = .15;                   // of the first mortgage a year, repaid early without penalty
const SPRING = [4, 5, 6], HARVEST = [9, 10];   // every run opens in September

export const EXAMPLE = {
  land: 4_000_000, mortgage: 1_200_000, rate: 6, yearsLeft: 20, renewsIn: 0, renewalRate: 6, penaltyMonths: 3,
  lineLimit: 300_000, lineRate: 8, cash: 100_000, sales: 700_000, costs: 480_000, living: 80_000,
  savingsRate: 2, insurance: .25, tradeCost: .5, badYear: 0, badLoss: 50,
};

/** The level monthly payment that repays `owed` over `months`. */
export const payment = (owed, yearly, months) => {
  const r = yearly / 1200;
  return owed <= 0 || months <= 0 ? 0 : r ? owed * r / (1 - (1 + r) ** -months) : owed / months;
};

/** Prices for one month of a path, in the farm's own currency. */
function pricesAt(path, month, currency) {
  const fx = currency === "CAD" ? path.cad[month] : 1;
  return { k: path.k[month], buck: path.usd[month] * fx, basket: path.usd[month] * path.bvib[month] * fx, crop: path.farm[month] * fx };
}

/** Run both farms. Amounts are in `currency`. Each month holds what each farm owes and owns. */
export function runFarm(farm, path, currency = "CAD") {
  const first = pricesAt(path, 0, currency), months = path.k.length - 1;
  const open = () => ({ mortgage: farm.mortgage, line: 0, unpaid: 0, cash: farm.cash, saved: 0, bucks: 0, cover: 0,
    pay: payment(farm.mortgage, farm.rate, farm.yearsLeft * 12), allowance: PREPAY * farm.mortgage,
    interest: 0, insurance: 0, fees: 0, relief: 0, dearer: 0, earned: 0, shortMonths: 0 });
  const usual = open(), buck = open(), rows = [];

  /** Turn BUCKs into money: as many as the farm needs and K has room for. */
  function issue(wanted, now, land) {
    const room = Math.max(0, USABLE * now.k * land / now.buck - buck.bucks), net = now.buck * (1 - farm.tradeCost / 100);
    const issued = Math.min(room, wanted / net);
    if (issued <= 0) return 0;
    buck.bucks += issued;
    buck.cover += issued / (USABLE * now.k);
    buck.fees += issued * (now.buck - net);
    return issued * net;
  }
  const settle = (side, key, amount) => { const paid = Math.min(side[key], Math.max(0, amount)); side[key] -= paid; return paid; };

  const mark = (month, now) => {
    const land = farm.land * now.basket / first.basket;
    const view = (s) => ({ mortgage: s.mortgage, line: s.line, unpaid: s.unpaid, bucks: s.bucks * now.buck,
      owed: s.mortgage + s.line + s.unpaid + s.bucks * now.buck, savings: s.cash + s.saved, worth: land + s.cash + s.saved - s.mortgage - s.line - s.unpaid - s.bucks * now.buck });
    rows.push({ month, usual: view(usual), buck: view(buck) });
  };
  mark(0, first);

  let before = first;
  for (let month = 1; month <= months; month++) {
    const now = pricesAt(path, month, currency), calendar = (month + 7) % 12 + 1, year = Math.ceil(month / 12);
    const land = farm.land * now.basket / first.basket, dearer = now.basket / first.basket;
    const crop = HARVEST.includes(calendar) ? farm.sales / 2 * now.crop / first.crop * (year === farm.badYear ? 1 - farm.badLoss / 100 : 1) : 0;
    const costs = farm.costs * dearer * (SPRING.includes(calendar) ? 1 / 24 + 1 / 6 : 1 / 24), living = farm.living * dearer / 12;
    const renewed = farm.renewsIn > 0 && month > farm.renewsIn * 12, rate = renewed ? farm.renewalRate : farm.rate;
    const buffer = farm.costs * dearer / 4;
    for (const side of [usual, buck]) {
      const isBuck = side === buck;
      if (isBuck) {
        buck.dearer += buck.bucks * (now.buck - before.buck);
        const relief = buck.bucks * RELIEF / 12;
        buck.bucks -= relief;
        buck.relief += relief * now.buck;
      }
      const owned = side.saved * (isBuck ? now.basket / before.basket - 1 : farm.savingsRate / 1200);
      side.saved += owned;
      side.earned += owned;
      if (farm.renewsIn > 0 && month === farm.renewsIn * 12 + 1) side.pay = payment(side.mortgage, farm.renewalRate, farm.yearsLeft * 12 - month + 1);
      if (month % 12 === 1) side.allowance = PREPAY * farm.mortgage;
      const onMortgage = side.mortgage * rate / 1200, onLine = (side.line + side.unpaid) * farm.lineRate / 1200;
      const cover = isBuck ? buck.cover * now.buck * farm.insurance / 1200 : 0;
      side.interest += onMortgage + onLine;
      side.insurance += cover;
      side.mortgage += onMortgage;
      const due = Math.min(side.pay, side.mortgage);
      side.mortgage -= due;
      side.cash += crop - costs - living - due - onLine - cover;

      if (side.cash < 0) side.cash += settle(side, "saved", -side.cash);
      if (isBuck && side.cash < 0) side.cash += issue(-side.cash, now, land);
      if (side.cash < 0) {
        const drawn = Math.min(-side.cash, Math.max(0, farm.lineLimit - side.line));
        side.line += drawn;
        side.unpaid -= side.cash + drawn;
        side.cash = 0;
      }
      if (isBuck) {                   // the dearest debts go first
        const got = issue(side.unpaid + side.line, now, land);
        settle(side, "line", got - settle(side, "unpaid", got));
        const penalty = rate / 1200 * farm.penaltyMonths, raised = issue(side.mortgage * (1 + penalty), now, land);
        side.mortgage -= raised / (1 + penalty);
        side.fees += raised - raised / (1 + penalty);
      }
      side.cash -= settle(side, "unpaid", side.cash);
      side.cash -= settle(side, "line", side.cash - buffer);
      const early = settle(side, "mortgage", Math.min(side.allowance, side.cash - buffer));
      side.allowance -= early;
      side.cash -= early;
      if (side.cash > buffer && side.mortgage < 1) { side.saved += side.cash - buffer; side.cash = buffer; }
      if (side.unpaid > 1) side.shortMonths += 1;
    }
    mark(month, now);
    before = now;
  }
  const ahead = rows.at(-1).buck.worth - rows.at(-1).usual.worth;
  return { rows, ahead, aheadOpening: ahead * first.basket / before.basket, basketRise: before.basket / first.basket - 1, buckRise: before.buck / first.buck - 1,
    cropRise: before.crop / first.crop - 1, shortMonths: { usual: usual.shortMonths, buck: buck.shortMonths },
    interest: { usual: usual.interest, buck: buck.interest },
    // Why the farms differ. These add up to `ahead`.
    why: { interest: usual.interest - buck.interest, relief: buck.relief, dearer: -buck.dearer, insurance: -buck.insurance,
      fees: -buck.fees, savings: buck.earned - usual.earned } };
}
