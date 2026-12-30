// What a basket share owns, and how much of it is a bet. The basket has plain
// weights. It leans away from them toward commodities that look cheap, on the
// idea that prices return to their usual level, and a sleeve may buy more of
// them on credit. The rest of what it holds above plain weight is drift.
const whole = (raw) => Number(raw) / 1e6;

/** Commodities split into plain weights, lean, drift and sleeve, with the BUCKs
 *  beside them and what the basket owes. The parts add up to equity. */
export function holdings(book) {
  if (!book) return null;
  const total = book.tokens.reduce((sum, t) => sum + whole(t.book_buck), 0);
  const share = (key) => book.tokens.reduce((sum, t) => sum + t[key], 0);
  const weights = share("weight"), targets = book.tokens.some((t) => t.target == null) ? 0 : share("target");
  const tokens = book.tokens.map((t) => {
    const held = whole(t.book_buck), plain = total * t.weight / weights;
    const target = targets ? total * t.target / targets : plain;
    const above = Math.max(0, held - plain), leaned = Math.min(above, Math.max(0, target - plain));
    return { held, plain, target, leaned, drift: above - leaned, sleeve: whole(t.sleeve_buck) };
  });
  const sum = (key) => tokens.reduce((n, t) => n + t[key], 0);
  const leaned = sum("leaned"), drift = sum("drift");
  return { tokens, plain: total - leaned - drift, leaned, drift, sleeve: sum("sleeve"), hasSleeve: book.has_sleeve,
    bucks: whole(book.pool_buck) + whole(book.cash_buck), owed: whole(book.owed_buck), equity: whole(book.equity_buck) };
}

/** Gain on every rebalancing trade so far: what was bought, at the latest
 *  prices, less what it cost, and the reverse for sales. */
export function tradingGain(rows, tokens) {
  const now = rows.at(-1)?.sb ?? [];
  let gain = 0, traded = 0;
  for (const { rebalanceFills } of rows) for (const fill of rebalanceFills) {
    if (!now[fill.token]) continue;
    const buck = whole(fill.buck_amount), worth = Number(fill.token_amount) / 10 ** tokens[fill.token].decimals * whole(now[fill.token]);
    gain += fill.side === "buy" ? worth - buck : buck - worth;
    traded += buck;
  }
  return { gain, traded };
}
