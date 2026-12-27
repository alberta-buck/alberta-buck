// Owners who need no loan. They insure and issue once it pays for the trouble,
// which goes with the home and not with the BUCKs: relief on what they issue,
// less insurance. A high K, a dear BUCK or a high yield brings more of them in.
// They invest what they raise, and buy BUCKs back when it no longer pays.
import { USUAL_YIELD } from "./savings-market.js";
import { PREMIUM_RATE_BP, UTILIZATION_BP, issueRoom } from "./issue-principal.js";

const RAW = 1_000_000n, PPM = 1_000_000n, LOT = 2_000n * RAW;
const RELIEF = .02;
const SPREAD = .008;                  // how much more the last owner asks than the first
const JOIN_DAYS = 365;                // they take about a year to come or go
const DEPTH_BP = 50n;
const TRADE_DAYS = 30n;               // and issue what they have room for over a month
export const HOME_YEARS = 3.7;        // homes and land in yearly wages: 2.6 years of output, 70% of it wages
const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;
const ppm = (x) => BigInt(Math.round(x * 1e6));

/** Yearly gain from insuring a home and issuing all K allows, as a share of the
 *  home. `premium` is how dear the BUCK is, which they expect to end in a year. */
export function issuingGain({ k, premium, rate = USUAL_YIELD }) {
  return Number(UTILIZATION_BP) / 10_000 * k * (RELIEF + rate - USUAL_YIELD + premium) - Number(PREMIUM_RATE_BP) / 10_000;
}

/** Share of these owners for whom that gain is enough. */
export const shareWilling = (gain, asks) => Math.min(1, Math.max(0, (gain - asks) / SPREAD));

/** Largest order today, in bp of the pool. The group is many owners, not one
 *  wallet: while the BUCK is dear they go on selling, and while it is cheap
 *  leavers go on buying, until the price is fair. An order of x% moves it 2x%. */
export const orderDepth = (premiumPpm) => max(DEPTH_BP, (premiumPpm < 0n ? -premiumPpm : premiumPpm) / 200n);

/** One day of the group `c`. `owners` lends its order book: buy, issue and retire. */
export async function tradeWealthy(owners, world, c, market) {
  const { operating, settings } = owners, wages = operating.businesses.reduce((sum, firm) => sum + operating.openingYearlyWages(firm), 0n);
  const counted = owners.cohorts.reduce((sum, other) => other === c ? sum : sum + other.enrolled, 0n);
  const homes = ppm(HOME_YEARS) * wages / PPM - counted;
  if (homes <= 0n) return false;
  const premium = Number(market.premium) / 1e6;
  c.premium = c.premium === undefined ? 0 : c.premium * .95 + premium * .05;       // about a month's prices
  c.gain = issuingGain({ k: Number(market.k) / 1e18, premium: c.premium, rate: operating.market?.rate });
  const most = settings.wealthy_pct / 100, want = most * shareWilling(c.gain, settings.wealthy_asks_bp / 10_000);
  const depth = orderDepth(market.premium);
  const before = c.willing;
  c.willing += (want - before) / JOIN_DAYS;
  c.enrolled = min(c.face, homes * ppm(c.willing) / PPM);
  if (c.willing < before && c.principal) {        // leavers buy back what they issued
    c.leaving += c.principal * ppm(1 - c.willing / before) / PPM;
    c.leaving = min(c.leaving, c.principal);
  } else if (want > before) c.leaving = 0n;
  if (c.leaving >= LOT) {
    const cost = c.leaving * market.q.price_num / market.q.price_den;
    if (cost > c.cash) {
      const got = await operating.usdcFlows.release(world, operating.citizen, c, cost - c.cash);
      c.cash += got;
      c.book.prepay_usdc += got;
    }
    if (!await owners.buy(world, c, market, cost, market.premium < 0n ? depth : DEPTH_BP)) return false;
    const held = c.principal;
    await owners.retire(world, c);
    c.leaving = c.leaving > held - c.principal ? c.leaving - (held - c.principal) : 0n;
    return true;
  }
  const room = issueRoom({ enrolled: c.enrolled, k: market.k, principal: c.principal });
  if (want <= 0 || room < LOT) { c.status = want > 0 ? "no-room" : "price"; return false; }
  const traded = await owners.issue(world, c, market, max(room / TRADE_DAYS, LOT), room, market.premium > 0n ? depth : DEPTH_BP);
  if (c.needGate && c.status === "funding-gate") return traded;
  const spare = c.cash;                           // what the sale raised joins citizens' savings
  if (spare >= RAW) {
    await world.netSettlementOps.payExact(c.address, operating.citizen.address, spare);
    operating.usdcFlows.creditProceeds(spare);
    c.cash -= spare;
    c.book.invested_usdc += spare;
  }
  return traded;
}
