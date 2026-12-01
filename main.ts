// Slow EMA trend bot for the btc-race-24h-20261201-1800 bounty.
//
// Idea: on 1-minute cbBTC/USDC bars the 1-minute noise (about 7 bps of
// standard deviation) is far smaller than a full round trip's cost (about
// 26 bps in fees, slippage and pool impact), so the bot never scalps. It
// waits for a slow, confirmed uptrend and then rides it, exiting only when
// the trend turns, a take-profit or stop-loss is hit, or the hold gets too
// old. Every decision is a pure function of the bars seen so far, computed
// in integers, so two runs on the same data answer identically.
//
//   entry: flat, 240+ bars seen, fast EMA (90) above slow EMA (240) by >= 5 bps
//   exit:  fast EMA back below slow EMA, or +400 bps vs entry, or -200 bps,
//          or 720 bars held (12 hours)
//   size:  full cash on entry, whole position on exit; max_slippage 200 bps

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// EMA lengths, in bars (1-minute bars).
const FAST_LEN = 90n;
const SLOW_LEN = 240n;
// Entry needs the fast EMA above the slow EMA by at least this many bps.
const GAP_BPS = 5n;
// Exits, in bps against the close the entry was decided on.
const TAKE_PROFIT_BPS = 400n;
const STOP_LOSS_BPS = 200n;
// Longest a position may be held, in bars.
const MAX_HOLD_BARS = 720n;
// Slippage cap on every order, in bps from the latest close.
const MAX_SLIPPAGE_BPS = 200;
// Fixed-point scale for the EMAs (prices are integers; the EMAs stay integers).
const SCALE = 1_000_000n;
const BPS = 10_000n;

interface TrendState {
  barsSeen: bigint;
  emaFast: bigint | null;
  emaSlow: bigint | null;
  entryClose: bigint | null;
  entryBar: bigint;
}

const trend: TrendState = {
  barsSeen: 0n,
  emaFast: null,
  emaSlow: null,
  entryClose: null,
  entryBar: 0n,
};

/** One EMA step in fixed point: ema += (close * SCALE - ema) * 2 / (len + 1). */
function emaStep(prev: bigint | null, close: bigint, len: bigint): bigint {
  if (prev === null) return close * SCALE;
  return prev + ((close * SCALE - prev) * 2n) / (len + 1n);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    trend.barsSeen += 1n;
    trend.emaFast = emaStep(trend.emaFast, close, FAST_LEN);
    trend.emaSlow = emaStep(trend.emaSlow, close, SLOW_LEN);
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (held > 0n) {
      // Holding: sell the whole position when the trend turns, when the
      // take-profit or the stop-loss is reached, or when the hold gets old.
      // The entry reference is the close the buy was decided on; a fill a
      // minute later lands within a few bps of it. If that reference was
      // ever lost (a rejected order, say), fall back to the position's own
      // cost basis so the exits still work.
      let entry = trend.entryClose;
      if (entry === null) {
        const pos = state.positions.get(SYMBOL);
        const sym = state.symbols.get(SYMBOL);
        if (pos !== undefined && pos.qty > 0n && sym !== undefined) {
          const num = BigInt(sym.qty_scale + sym.price_scale);
          const den = BigInt(state.hello.capital.quote_scale);
          entry = (pos.cost * 10n ** num) / (pos.qty * 10n ** den);
          trend.entryClose = entry;
          trend.entryBar = trend.barsSeen;
        }
      }
      const fast = trend.emaFast;
      const slow = trend.emaSlow;
      if (entry === null || fast === null || slow === null) return [];
      const retBps = ((close - entry) * BPS) / entry;
      const heldBars = trend.barsSeen - trend.entryBar;
      const trendTurned = fast < slow;
      const tookProfit = retBps >= TAKE_PROFIT_BPS;
      const stoppedOut = retBps <= -STOP_LOSS_BPS;
      const tooOld = heldBars >= MAX_HOLD_BARS;
      if (trendTurned || tookProfit || stoppedOut || tooOld) {
        trend.entryClose = null;
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    // Flat: only enter once the slow EMA has had its full lookback, and only
    // when the fast EMA sits clearly above it, so a flat stretch of bars or
    // a sideways chop never triggers a buy.
    if (trend.barsSeen <= SLOW_LEN) return [];
    const fast = trend.emaFast;
    const slow = trend.emaSlow;
    if (fast === null || slow === null) return [];
    if (fast <= slow) return [];
    if (((fast - slow) * BPS) / slow < GAP_BPS) return [];
    if (state.cash < 1_000_000n) return [];
    trend.entryClose = close;
    trend.entryBar = trend.barsSeen;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
