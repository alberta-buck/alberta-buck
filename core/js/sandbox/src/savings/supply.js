// A slice's angle is its share of this close. Radius compares the same
// category's absolute balance at two closes, independent of total growth.
export const RING = 116;
export const INNER = 58;
export const RADIUS_RANGE = 40;
const TAU = 2 * Math.PI;

export function supplySlices(rows, index, view, days) {
  const basket = view === "shares" || view === "withoutSeed";
  const book = (row) => {
    if (!basket) return row?.supplyBreakdown?.[view];
    const shares = row?.basketOwnership?.shares;
    if (view !== "withoutSeed" || !shares) return shares;
    const { deployer, simlp, ...remaining } = shares;
    return remaining;
  };
  const close = rows[index], current = book(close);
  if (!current) return null;
  const start = close.day - days;
  const priorRow = rows[index - days]?.day === start ? rows[index - days]
    : rows.findLast((row) => row.day === start);
  const prior = book(priorRow);
  const totalOf = (book) => Object.values(book).reduce((s, b) => s + BigInt(b), 0n);
  const total = totalOf(current);
  // Filtering changes the angle denominator, never the price of a share.
  const shares = basket ? BigInt(close.basketOwnership.totalShares) : 0n;
  const mark = (n) => shares ? BigInt(close.basketOwnership.equityBuck) * n / shares : 0n;
  const compare = (now, before) => {
    const delta = before === null ? null : now - before;
    const growth = before === null || !before ? null : Number(delta) / Number(before);
    return { now, before, delta, growth, isNew: before === 0n && now > 0n };
  };
  const slices = [];
  let counted = 0n;
  for (const key of new Set([...Object.keys(current), ...Object.keys(prior ?? {})])) {
    const now = BigInt(current[key] ?? 0);
    const before = prior ? BigInt(prior[key] ?? 0) : null;
    if (!now && !before) continue;
    const change = compare(now, before);
    // A fixed square-root scale makes small day-to-day moves visible.
    const g = change.isNew ? 1 : (change.growth ?? 0);
    const radius = RING + Math.sign(g) * RADIUS_RANGE * Math.sqrt(Math.min(Math.abs(g) / 0.25, 1));
    const startAngle = total ? TAU * Number(counted) / Number(total) : 0;
    counted += now;
    const endAngle = total ? TAU * Number(counted) / Number(total) : 0;
    const position = basket ? {
      receipts: close.basketOwnership.receipts[key] ?? 0,
      mark: mark(now),
    } : {};
    slices.push({ key, ...change, ...position, share: total ? Number(now) / Number(total) : 0, radius, startAngle, endAngle });
  }
  const summary = compare(total, prior ? totalOf(prior) : null);
  if (basket) {
    summary.mark = mark(total);
    summary.receipts = slices.reduce((sum, s) => sum + s.receipts, 0);
  }
  return { day: close.day, from: prior ? start : null, slices, total: summary };
}

// Two arcs also cover a single holder owning 100% of the supply.
export function sectorPath({ startAngle: a, endAngle: b, radius: r }) {
  if (a === b) return "";
  const xy = (radius, angle) => [radius * Math.sin(angle), -radius * Math.cos(angle)].join(" ");
  const arc = (radius, clockwise, angle) => `A ${radius} ${radius} 0 0 ${clockwise} ${xy(radius, angle)}`;
  const mid = (a + b) / 2;
  return [`M ${xy(r, a)}`, arc(r, 1, mid), arc(r, 1, b), `L ${xy(INNER, b)}`,
    arc(INNER, 0, mid), arc(INNER, 0, a), "Z"].join(" ");
}

// Explicit keys also serve as the allowlist for downloads.
export const supplyGroups = {
  basket: ["BuckBasket", "var(--s1)"],
  simlp: ["Bootstrap LP", "#d88917"],
  opening_depositor: ["Opening depositor", "#217fba"],
  opening_property: ["Opening owner", "#79a331"],
  owners: ["Refinancing owners", "#2f8f5b"],
  community_lp: ["Citizens' liquidity", "#6f8fd0"],
  households: ["Households", "#a46bd4"],
  desk: ["Monetary desk", "#d6527b"],
  shock: ["Shock wallet", "#b58a54"],
  projects: ["Building projects", "#8a6d3b"],
  jubilee_deferred: ["Deferred principal", "#75869c"],
  pool_buck_usdc: ["BUCK / USDC pool", "#4174bd"],
  pools_token_buck: ["Commodity pools", "#1a998b"],
  citizens: ["Citizens", "#d55530"],
  businesses: ["Businesses", "#605dc5"],
  pending_savings: ["Pending savings", "#cb7372"],
  jubilee_fund: ["Jubilee fund", "#5f933d"],
  insurer: ["Insurance", "#b25394"],
  treasury: ["Gov / arbitrage", "#0d819f"],
  other: ["Other / rounding", "var(--s4)"],
};

// The ordinary opening comes from the deployer. A protected-core world
// instead subscribes via SimLP. Treasury shares have no NFT.
export const receiptGroups = {
  deployer: ["Opening depositor", "#4174bd"],
  simlp: supplyGroups.simlp,
  citizens: supplyGroups.citizens,
  businesses: supplyGroups.businesses,
  debtor: ["Debtors", "#a46bd4"],
  saver: ["Savers", "#149a87"],
  investor: ["Investors", "#d88917"],
  jubilee_fund: supplyGroups.jubilee_fund,
  treasury: ["Treasury", "#ad537a"],
  opening_property: supplyGroups.opening_property,
  desk: supplyGroups.desk,
  insurer: supplyGroups.insurer,
  shock: supplyGroups.shock,
  other: ["Other owners", "var(--s4)"],
};
