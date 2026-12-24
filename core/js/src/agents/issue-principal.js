// Draw BUCK against an insured facility. Shared by property owners and firms.
import { IssuancePending } from "../net-world.js";

const BP = 10_000n, WAD = 10n ** 18n;
export const PREMIUM_RATE_BP = 25n;          // yearly insurance on accepted collateral, ten years paid up front
const PREMIUM_WAD = PREMIUM_RATE_BP * 10n * WAD / BP;
export const UTILIZATION_BP = 9_500n;        // keep a little room below the K limit
const min = (a, b) => a < b ? a : b;
const excess = (a, b) => a > b ? a - b : 0n;

/** Issuing capacity at K. Existing principal is never called when K falls. */
export function issueRoom({ enrolled, k, principal }) {
  return excess(enrolled * min(k, WAD) / WAD * UTILIZATION_BP / BP, principal);
}

/** Additional face to activate before drawing `amount`. After K falls the
 *  active cover may no longer support existing principal, so the new cover
 *  must make up that gap as well as support the draw and its premium. */
export function coverageFor({ amount, principal, activated, k }) {
  const spread = k - PREMIUM_WAD;
  if (spread <= 0n) return null;
  const short = excess(principal + amount, activated * k / WAD);
  return short ? short * WAD * 1002n / (spread * 1000n) + 1n : 0n;
}

/** Size a draw of up to `wanted`, or null while K cannot carry the premium. */
export async function planDraw(ops, { id, enrolled, face, activated, principal }, wanted, k) {
  const free = await ops.quoteIssue(id, 0n);
  if (wanted <= free.maxSpendable) return { amount: wanted, coverage: 0n, quote: free };
  const needed = coverageFor({ amount: wanted, principal, activated, k });
  if (needed === null) return null;
  const coverage = min(excess(min(enrolled, face), activated), needed);
  const quote = coverage ? await ops.quoteIssue(id, coverage) : free;
  return { amount: min(wanted, quote.maxSpendable), coverage, quote };
}

/** Returns false on a confirmed refusal. An unknown outcome throws. */
export async function executeDraw(world, owner, id, { amount, coverage, quote }) {
  const premiumPool = await world.session.call(world.buck, "insurerPool", [world.operator.account.address]);
  try {
    await world.netCreditOps.issueCandidate(owner, { tokenId: id, coverage, requestedSpendable: amount,
      maxPremium: quote.premium, premiumPool, reasons: [] });
    return true;
  } catch (error) {
    if (!(error instanceof IssuancePending) || !error.reverted) throw error;
    return false;
  }
}
