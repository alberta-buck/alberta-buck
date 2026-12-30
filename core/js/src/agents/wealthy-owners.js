// Owners who need no loan. Nobody checks the value of their home every day: an
// owner looks at it every few years, on a day drawn at random. If a year's gain
// seems worth the trouble they apply. Some weeks later, with the home appraised
// and the closing costs known, they look again at that day's price and K. Many
// give up there. The rest insure the home, issue all it allows, and invest the
// money. Relief, a high K, a dear BUCK or a high yield makes it worth more.
// Later they sell those investments and redeem: when the home is sold, or when
// they look again and the BUCK is cheap enough to make redeeming better than
// waiting for relief.
import { USUAL_YIELD } from "./savings-market.js";
import { uniform } from "./household-policy.js";
import { PREMIUM_RATE_BP, UTILIZATION_BP } from "./issue-principal.js";

const RAW = 1_000_000n, PPM = 1_000_000n, BP = 10_000n, WAD = 10n ** 18n, LOT = 2_000n * RAW;
const RELIEF = .02;
const SPREAD = .008;                  // how much more the last owner asks than the first
const YEAR = 365;
const HOME = 500_000;                 // the average home; one is worth from half to one and a half times this
const CLOSING = .003;                 // closing costs, spread over the years until the next look: at most this share of the home a year
const CLOSING_DAYS = [14, 60];        // from applying to closing
const SETTLE_DAYS = 7n;               // from closing to trading
const ORDER_BP = 200n;                // all their orders in one day, at most 2% of the pool
export const HOME_YEARS = 3.7;        // homes and land in yearly wages: 2.6 years of output, 70% of it wages
const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;
const excess = (a, b) => a > b ? a - b : 0n;
const ppm = (x) => BigInt(Math.round(x * 1e6));
const unit = (x) => Math.min(1, Math.max(0, x));

/** Yearly gain from insuring a home and issuing all K allows, as a share of the
 *  home. `premium` is how dear the BUCK is, which they expect to end in a year. */
export function issuingGain({ k, premium, rate = USUAL_YIELD }) {
  return Number(UTILIZATION_BP) / 10_000 * k * (RELIEF + rate - USUAL_YIELD + premium) - Number(PREMIUM_RATE_BP) / 10_000;
}

/** How many of many independent events happen today, when `mean` are expected. */
export function arrivals(mean, draw) {
  let n = 0;
  for (let left = mean; (left += Math.log(draw(n))) > 0;) n++;
  return n;
}

/** Share of the issuers looking today who redeem. Insurance is already paid, so
 *  keeping a BUCK outstanding earns relief, extra yield and any dearness. None
 *  redeem while that is the full 2% relief, and all do once it is nothing. */
export const shareRedeeming = ({ premium, rate = USUAL_YIELD }) => unit(-(rate - USUAL_YIELD + premium) / RELIEF);

/** One day of the group `c`. `owners` lends its order book: buy, issue and retire. */
export async function tradeWealthy(owners, world, c, market) {
  const { operating, settings } = owners, { q, k } = market;
  const wages = operating.businesses.reduce((sum, firm) => sum + operating.openingYearlyWages(firm), 0n);
  const counted = owners.cohorts.reduce((sum, other) => other === c ? sum : sum + other.enrolled, 0n);
  const homes = excess(ppm(HOME_YEARS) * wages / PPM, counted) * BigInt(settings.wealthy_pct) / 100n;
  const perHome = k * UTILIZATION_BP / BP;                  // WAD
  const premium = Number(market.premium) / 1e6, rate = operating.market?.rate;
  c.premium = (c.premium ?? 0) * .95 + premium * .05;       // about a month's prices
  const gain = (dear) => issuingGain({ k: Number(k) / 1e18, premium: dear, rate });
  const looking = 1 / (YEAR * settings.wealthy_look_years);
  const { day } = owners, draw = (key) => uniform(owners.seed, "wealthy", `${day}/${key}`);
  const taken = (perHome ? (c.principal + c.due) * WAD / perHome : 0n) + c.applied.reduce((sum, a) => sum + a.home, 0n);
  c.gain = gain(c.premium);
  const lookers = arrivals(Number(excess(homes, taken) / RAW) / HOME * looking, (i) => draw(`look/${i}`));
  for (let i = 0; i < lookers; i++) {
    const asks = settings.wealthy_asks_bp / 10_000 + SPREAD * draw(`asks/${i}`);
    if (c.gain < asks) continue;
    const [soon, late] = CLOSING_DAYS;
    c.applied.push({ home: BigInt(Math.round(HOME * (.5 + draw(`home/${i}`)))) * RAW, asks: asks + CLOSING * draw(`costs/${i}`),
      closes: day + soon + Math.floor((late - soon + 1) * draw(`days/${i}`)) });
    c.applications += 1;
  }
  // They close in turn, no faster than the pool can take their BUCKs, and at the price of that day.
  c.applied.sort((x, y) => x.closes - y.closes);
  const weekly = market.q.reserve_buck * ORDER_BP * SETTLE_DAYS / BP, now = gain(premium);
  while (c.applied.length && c.applied[0].closes <= day && c.due < weekly) {
    const { home, asks } = c.applied.shift();
    if (now >= asks) c.due += home * perHome / WAD;
    else c.abandoned += 1;
  }
  const going = shareRedeeming({ premium: c.premium, rate }) * looking + settings.turnover_pct / 100 / YEAR;
  c.leaving = min(c.principal, c.leaving + c.principal * ppm(going) / PPM);
  const swapped = min(c.due, c.leaving);                    // one owner's issue pays for another's redemption
  c.due -= swapped;
  c.leaving -= swapped;
  c.swapped += swapped;
  if (c.leaving >= LOT) {
    const cost = max(c.leaving / SETTLE_DAYS, LOT) * q.price_num / q.price_den;
    if (cost > c.cash) {                                    // savers buy the investments they sell
      const got = await operating.usdcFlows.release(world, operating.citizen, c, cost - c.cash);
      c.cash += got;
      c.book.prepay_usdc += got;
      if (operating.market) operating.market.wanted += got;
    }
    if (!await owners.buy(world, c, market, cost, ORDER_BP)) return false;
    const held = c.principal;
    await owners.retire(world, c);
    const retired = excess(held, c.principal);
    c.leaving = excess(c.leaving, retired);
    if (held) c.enrolled -= c.enrolled * retired / held;
    return true;
  }
  if (c.due < LOT) { c.status = c.applied.length ? "waiting" : "price"; return false; }
  if (perHome) c.enrolled = min(c.face, max(c.enrolled, (c.principal + c.due) * WAD / perHome + 1n));
  const held = c.principal;
  const traded = await owners.issue(world, c, market, max(c.due / SETTLE_DAYS, LOT), c.due, ORDER_BP);
  c.due = excess(c.due, excess(c.principal, held));
  if (c.status === "funding-gate") return traded;
  const spare = c.cash;                                     // what the sale raised is invested
  if (spare >= RAW) {
    await world.netSettlementOps.payExact(c.address, operating.citizen.address, spare);
    operating.usdcFlows.creditProceeds(spare);
    c.cash -= spare;
    c.book.invested_usdc += spare;
  }
  return traded;
}
