// Firms differ in how much they make from the same people and assets. Good
// ones win customers. Those that cannot cover wages and wear renew nothing,
// buy nothing, and close if it lasts. Other firms take over their customers,
// staff and usable assets, and settle the BUCKs still owed on them.
//
// Each wallet stands for many firms, so this keeps the spread inside it: how
// its assets and customers divide between levels of productivity.
//   Spread: a 90th percentile US plant makes 1.92 times a 10th percentile one
//   from the same inputs, or 25% a standard deviation (Syverson 2011).
//   Yearly luck: 60-80% of an edge lasts a year (the same survey).
//   Closures: 3% of the most productive and 7% of the least productive US
//   concrete plants a year (Collard-Wexler). Counting every small business,
//   11.9% close a year in Canada (Statistics Canada, 2023).
//   Recovery: plant and equipment fetch about 35% of book value in US
//   bankruptcies (Kermani and Ma 2023).
const YEAR = 365, STEP_DAYS = 7;
const NORMAL_DECILES = [-1.645, -1.036, -.674, -.385, -.126, .126, .385, .674, 1.036, 1.645];
const FADE = .3;                      // share of firms whose edge is drawn again in a year
const LOSS_YEARS = 3;                 // how long a losing firm lasts, on average. Gives about 5% a year
export const RECOVERY = .35;
const total = (values) => values.reduce((a, b) => a + b, 0);

export class FirmTurnover {
  /** `spreadPct` is a standard deviation of productivity. `switchPct` is the
   *  customers a year gained by a firm twice as productive as the average.
   *  `costs` are the average firm's costs over its sales at the opening. */
  constructor({ spreadPct, switchPct, costs }) {
    Object.assign(this, { spreadPct, switchPct });
    this.levels = NORMAL_DECILES.map((z) => Math.exp(z * spreadPct / 100));
    this.shares = this.levels.map(() => 1 / this.levels.length);
    this.opening = 1;
    // Open on the mix this turnover settles at, so output starts level.
    for (let week = 0; week < 40 * 52; week++) this.step(costs);
    this.opening = this.mean;
  }

  get mean() { return total(this.shares.map((share, i) => share * this.levels[i])); }
  /** Output from the same people and assets, against the opening. */
  get productivity() { return this.mean / this.opening; }

  /** Which levels lose money when the average firm spends `costs` of its sales. */
  losing(costs) { const { mean } = this; return this.levels.map((level) => costs * mean > level); }
  losingShare(costs) { const losing = this.losing(costs); return total(this.shares.map((share, i) => losing[i] ? share : 0)); }

  /** One week. Returns the share of assets and customers whose firms closed. */
  step(costs) {
    const dt = STEP_DAYS / YEAR, { mean } = this, losing = this.losing(costs), n = this.levels.length;
    let closed = 0;
    this.shares = this.shares.map((share, i) => {
      const gone = losing[i] ? share * dt / LOSS_YEARS : 0;
      closed += gone;
      const kept = (share - gone) * Math.max(0, 1 + this.switchPct / 100 * (this.levels[i] / mean - 1) * dt);
      return kept * (1 - FADE * dt) + FADE * dt / n;
    });
    const sum = total(this.shares);
    this.shares = this.shares.map((share) => share / sum);
    return closed;
  }
}
