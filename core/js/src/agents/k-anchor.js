const WAD = 10n ** 18n;

/** Move the resting K a day's share of the way toward the working K. */
export function nextAnchor(anchor, k, days) {
  return anchor + (k - anchor) / BigInt(days);
}

/** Trial governance rule. The controller's integrator leaks toward its resting
 *  K, so a wrong resting value leaves a standing price error. Follow the
 *  working K slowly instead. Setting it does not move K at that moment. */
export class KAnchorKeeper {
  constructor(days) { this.days = days; }

  async act(world, day, tick) {
    if (tick || !day) return;
    const { session, kctrl } = world;
    const [anchor, k] = await Promise.all([session.call(kctrl, "buckK0"), session.call(kctrl, "buckK")]);
    const next = nextAnchor(anchor, k, this.days);
    const gap = next > anchor ? next - anchor : anchor - next;
    if (gap < WAD / 1_000_000n) return;
    await session.send(kctrl, "setBuckK0", [next], { tag: `kctrl:anchor:d${day}` });
  }
}
