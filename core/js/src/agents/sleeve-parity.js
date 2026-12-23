const WAD = 10n ** 18n;

/** Sleeve credit at a given basket cost in BUCK: all of it at or below one,
 *  none once BUCK is `width` cheap. */
export function sleeveCredit(full, bvib, width = WAD / 100n) {
  const cheap = bvib > WAD ? bvib - WAD : 0n;
  return cheap >= width ? 0n : full * (width - cheap) / width;
}

/** Trial of a parity rule for the accumulation sleeve, applied once a day by
 *  the sleeve's governor. Less credit limits new purchases only. The sleeve
 *  sells what it holds on its own signal. A stale reference changes nothing. */
export class SleeveParityKeeper {
  constructor({ width = WAD / 100n } = {}) { this.width = width; this.changes = 0; }

  async act(world, day, tick) {
    const sleeve = world.machine.accumulationSleeve, { parity } = world.machine;
    if (tick || !sleeve || !await world.session.call(parity, "fresh")) return;
    const params = [...await world.session.call(sleeve, "params")];
    this.full ??= BigInt(params.at(-1));
    const next = sleeveCredit(this.full, BigInt(await world.session.call(parity, "rawValue")), this.width);
    const now = BigInt(params.at(-1)), gap = next > now ? next - now : now - next;
    // Ignore changes under a twentieth unless the rule reaches an end.
    if (next === now || (gap < this.full / 20n && next !== 0n && next !== this.full)) return;
    params[params.length - 1] = next;
    const names = ["neutralDays", "spanDays", "warmupDays", "release", "turn", "entry", "band", "size", "credit"];
    await world.session.send(sleeve, "setParams", [Object.fromEntries(names.map((name, i) => [name, params[i]]))],
      { tag: `sleeve:parity:d${day}` });
    this.changes++;
  }
}
