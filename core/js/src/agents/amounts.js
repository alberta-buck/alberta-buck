// Small helpers for whole token amounts.
export const min = (...values) => values.reduce((a, b) => a < b ? a : b);
export const excess = (a, b) => a > b ? a - b : 0n;

/** What each firm can pay when firms buy from each other in proportion to
 *  `sizes`. Each needs only the difference between what it buys and what it
 *  sells, `spare`. One that cannot find it buys less, and so sells less to others. */
export function buyFromEachOther(wanted, spare, sizes) {
  const total = sizes.reduce((a, b) => a + b, 0n);
  const sold = (paid) => {
    const all = paid.reduce((a, b) => a + b, 0n);
    return sizes.map((size) => all * size / total);
  };
  let paid = [...wanted];
  for (let round = 0; round < 60; round++) {
    const income = sold(paid), next = wanted.map((amount, i) => min(amount, spare[i] + income[i]));
    if (next.every((amount, i) => amount === paid[i])) break;
    paid = next;
  }
  // Rounds that have not settled are cut to what everyone can surely pay.
  const income = sold(paid);
  if (paid.some((amount, i) => amount > spare[i] + income[i])) paid = wanted.map((amount, i) => min(amount, spare[i]));
  return { paid, sold: sold(paid) };
}

/** Payments that settle the differences, as [from, to, amount]. */
export function settleDifferences({ paid, sold }) {
  const owed = paid.map((amount, i) => amount - sold[i]), out = [];
  for (const [from, amount] of owed.entries()) {
    let left = excess(amount, 0n);
    for (const to of owed.keys()) {
      if (!left || owed[to] >= 0n) continue;
      const part = min(left, -owed[to]);
      out.push([from, to, part]);
      owed[to] += part;
      left -= part;
    }
  }
  return out;
}
