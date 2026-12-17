// Polar Night SOL Hourly Sprint — cross-sectional mean-reversion rotation for a 72-bar,
// long-only window.
//
// The window is only three days of hourly bars with no warm-up, and the bar to beat is an
// equal-weight buy-and-hold of all seven assets. So the bot must not sit in cash waiting for a
// perfect signal (it would lag a rally it never joined), and it must not simply hold everything
// (that ties the baseline minus fees). At hourly horizons these assets overreact and snap back
// more than they trend, so the edge pursued here is buying relative laggards, not chasing the
// last few hours' winners. The shape that follows from that:
//
//   1. Seed: on the first tradable bar, buy a small equal-weight starter basket (~25% invested).
//      This keeps some pace with buy-and-hold while the first hours of evidence accumulate, and
//      the seven small fills already go most of the way to the 8-trade guardrail.
//   2. Score: every asset gets a volatility-adjusted reversal score — the negative of its
//      blended 6/14/28-bar return divided by realised volatility — plus a trend term (close vs
//      its EMA), so a laggard still above its own trend (a dip) outranks one in free fall (a
//      knife). Dividing by volatility stops the wildest memecoin from dominating the ranking
//      just by being loud. On the kit's dev window this reversal ranking beat the same bot
//      with a momentum ranking in most 72-bar sub-windows.
//   3. Rotate: every 12 bars, hold the top 4 scorers, weights proportional to score^1.5, each
//      capped under the 25% weight cap. Total exposure follows the market regime (median
//      10-bar return and breadth): near-fully invested in a broad uptrend, ~1/3 invested in a
//      broad downtrend — beating buy-and-hold in a fall is mostly about not being there.
//   4. Protect: a -7% stop from cost and a trailing exit (down 9% from the peak close since
//      entry, once up at least 5%) cut losers; a stopped symbol cools down for 6 bars. If the
//      portfolio drawdown passes 8%/12%, target exposure is scaled down further, keeping the
//      25% drawdown guardrail far away.
//   5. Pace: filled trades are counted from the fills feed; if the count is still short of the
//      guardrail late in the window, filters loosen and small rotation trades are forced, so a
//      flat, signal-free market cannot leave the entry under 8 trades.
//
// Rebalancing uses a dead-band (only trade a symbol whose weight is >8% of equity away from
// target) so fees (10 bps + 5 bps slippage each way) do not eat the edge. Sells are sent first;
// buys in the same reply are limited to cash already on hand, and any remainder is bought on the
// next bar once the sell proceeds land — the target is recomputed every bar anyway.
// Fully deterministic: no clock, no randomness, no environment, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_FRACTION = 0.25; // equal-weight seed basket on the first tradable bar
const TOP_N = 4; // assets held at once (4 x 25% cap can still reach full investment)
const MAX_WEIGHT = 0.24; // per-asset target cap, just under caps.max_weight_bps
const DEAD_BAND = 0.08; // only trade when |current - target| weight exceeds this
const REBALANCE_EVERY = 12; // rotation trades at most this often (stops act any bar); hourly
// scores flip-flop, and rebalancing on every flip pays 15 bps a side to chase noise
const STOP_LOSS = -0.07; // exit a position down this much from cost
const TRAIL_ARM = 0.05; // trailing exit arms once a position is up this much
const TRAIL_DROP = 0.09; // ...and fires on this fall from the peak close since entry
const COOLDOWN_BARS = 6; // bars a stopped symbol sits out
const MIN_TRADES = 8; // guardrail
const BUY_SLIPPAGE_BPS = 400; // refuse to chase a gap up; re-evaluate next bar instead
const SELL_SLIPPAGE_BPS = 1000; // exits should fill

/** Close history per symbol (raw scaled integers as floats; only ratios are used). */
const closes = new Map<string, number[]>();
/** Peak close seen while a position is open, per symbol. */
const peakClose = new Map<string, number>();
/** Seq until which a symbol is in post-stop cooldown. */
const cooldownUntil = new Map<string, number>();
let seeded = false;
let nextRebalance = 6; // let the seed basket ride until there is a few hours of evidence
let buyBar = -1; // bar after a rotation's sells, when proceeds can fund the buys
let filledTrades = 0;
let peakEquity = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

/** Return over the last `lookback` bars (or all available history if shorter); null if <2 bars. */
function trailingReturn(values: number[], lookback: number): number | null {
  const n = values.length;
  if (n < 2) return null;
  const back = Math.min(lookback, n - 1);
  const then = values[n - 1 - back]!;
  if (then <= 0) return null;
  return values[n - 1]! / then - 1;
}

/** Standard deviation of hourly log-ish returns over the last `lookback` bars. */
function realisedVol(values: number[], lookback: number): number {
  const n = values.length;
  const rets: number[] = [];
  for (let i = Math.max(1, n - lookback); i < n; i++) {
    if (values[i - 1]! > 0) rets.push(values[i]! / values[i - 1]! - 1);
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

interface Scored {
  symbol: string;
  score: number;
  ret10: number;
}

/** Volatility-adjusted multi-horizon reversal (negative momentum) plus a trend term. */
function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const values = closes.get(symbol) ?? [];
    if (values.length < 3 || state.close(symbol) === null) continue;
    const vol = Math.max(realisedVol(values, 20), 0.002);
    let score = 0;
    let weightSum = 0;
    for (const [lookback, weight] of [[6, 0.35], [14, 0.4], [28, 0.25]] as const) {
      const ret = trailingReturn(values, lookback);
      if (ret === null) continue;
      // Risk-adjust: a return earned at half the volatility counts double.
      score += weight * (ret / (vol * Math.sqrt(Math.min(lookback, values.length - 1)) + 0.004));
      weightSum += weight;
    }
    if (weightSum === 0) continue;
    // Reversal: the assets that fell most (per unit of volatility) rank first — hourly
    // cross-sectional moves in these names snap back more often than they continue.
    score = -score / weightSum;
    const trend = values[values.length - 1]! / ema(values, Math.min(12, values.length)) - 1;
    score += 2.5 * trend; // above its EMA is worth a nudge, below it a penalty
    if (state.positions.has(symbol)) score += 0.18; // hysteresis: a challenger must win clearly
    out.push({ symbol, score, ret10: trailingReturn(values, 10) ?? 0 });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Total invested fraction for the current regime: broad strength -> full, broad weakness -> light. */
function targetExposure(scored: Scored[], state: BarsState): number {
  if (scored.length === 0) return STARTER_FRACTION;
  const rets = scored.map((s) => s.ret10).sort((a, b) => a - b);
  const median = rets[Math.floor(rets.length / 2)]!;
  const breadth = scored.filter((s) => s.ret10 > 0).length / scored.length;
  let exposure: number;
  if (median > 0.015 && breadth >= 0.57) exposure = 0.96;
  else if (median > 0) exposure = 0.82;
  else if (median > -0.015) exposure = 0.58;
  else if (median > -0.04) exposure = 0.38;
  else exposure = 0.22;
  // De-risk into a portfolio drawdown; the guardrail is 25%, stay nowhere near it.
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const drawdown = equity / peakEquity - 1;
    if (drawdown < -0.12) exposure *= 0.35;
    else if (drawdown < -0.08) exposure *= 0.6;
  }
  return exposure;
}

/** Target weight per symbol (0 for anything not held). */
function targetWeights(state: BarsState, scored: Scored[]): Map<string, number> {
  const targets = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);
  const eligible = scored.filter(
    (s) => (cooldownUntil.get(s.symbol) ?? -1) <= state.seq && s.score > -0.9,
  );
  // In a broad sell-off every score can be deeply negative; still hold the least-bad names at
  // the regime's reduced exposure rather than dumping everything and buying it back later.
  const picked = (eligible.length > 0 ? eligible : scored.slice(0, 2)).slice(0, TOP_N);
  if (picked.length === 0) return targets;
  const exposure = targetExposure(scored, state);
  // Shift scores so the weakest pick still gets a small weight, then concentrate by score^1.5.
  const floor = Math.min(...picked.map((s) => s.score));
  const raw = picked.map((s) => Math.pow(s.score - floor + 0.25, 1.5));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  picked.forEach((s, i) => {
    targets.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]!) / rawSum));
  });
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      const values = closes.get(symbol) ?? [];
      if (close !== null) values.push(Number(close));
      closes.set(symbol, values);
      if (state.positions.has(symbol) && close !== null) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, Number(close)));
      } else if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
      }
    }
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Seed basket: equal weight, first tradable bar only.
    if (!seeded) {
      seeded = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length > 0) {
        const slice = Math.floor((equity * STARTER_FRACTION) / priced.length);
        for (const symbol of priced) {
          if (slice >= minNotional) {
            orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(slice), max_slippage_bps: BUY_SLIPPAGE_BPS });
          }
        }
        if (orders.length > 0) return orders;
      }
    }

    const scored = scoreAll(state);
    if (scored.length === 0) return [];
    const targets = targetWeights(state, scored);

    // Protective exits first: stop-loss and trailing stop override the target weights.
    const forcedExit = new Set<string>();
    for (const [symbol, position] of state.positions) {
      const value = Number(state.value(symbol, position.qty));
      const cost = Number(position.cost);
      if (cost <= 0 || value < Number(state.hello.fees.min_notional_quote_units)) continue;
      const pnl = value / cost - 1;
      const closeNow = closes.get(symbol)?.at(-1);
      const peak = peakClose.get(symbol);
      const trailingHit =
        pnl > 0 && peak !== undefined && closeNow !== undefined &&
        value / cost - 1 > -1 && peak > 0 && closeNow / peak - 1 < -TRAIL_DROP &&
        // only trail once the position has actually been up TRAIL_ARM at its peak
        peak / (closeNow / (1 + pnl)) - 1 >= TRAIL_ARM;
      if (pnl < STOP_LOSS || trailingHit) {
        forcedExit.add(symbol);
        targets.set(symbol, 0);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }

    const rotating = state.seq >= nextRebalance;
    const buying = rotating || state.seq === buyBar;

    // Sells: exits and trims beyond the dead-band (rotation bars only; stops any bar).
    let cashAvailable = Number(state.cash);
    for (const [symbol, position] of state.positions) {
      if (!rotating && !forcedExit.has(symbol)) continue;
      const value = Number(state.value(symbol, position.qty));
      const weight = value / equity;
      const target = targets.get(symbol) ?? 0;
      if (forcedExit.has(symbol) || target === 0) {
        if (value >= minNotional) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      } else if (weight - target > DEAD_BAND) {
        const excess = (weight - target) * equity;
        const fraction = Math.min(1, excess / Math.max(value, 1));
        const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
        if (qty > 0n && excess >= minNotional) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    // Buys: top up underweight targets with cash already on hand (sell proceeds land next bar).
    const buyCandidates = !buying ? [] : [...targets.entries()]
      .filter(([symbol, target]) => target > 0 && !forcedExit.has(symbol))
      .map(([symbol, target]) => {
        const held = state.positions.get(symbol);
        const value = held ? Number(state.value(symbol, held.qty)) : 0;
        return { symbol, target, deficit: target * equity - value };
      })
      .filter((c) => c.deficit > DEAD_BAND * equity)
      .sort((a, b) => b.deficit - a.deficit);
    for (const candidate of buyCandidates) {
      if (cashAvailable < minNotional) break;
      const room = Number(state.weightRoom(candidate.symbol));
      const spend = Math.floor(Math.min(candidate.deficit, cashAvailable, room));
      if (spend < minNotional) continue;
      const impact = state.impactBps(candidate.symbol, BigInt(spend));
      if (impact !== null && impact > 60n) continue; // pool too thin for this size; skip, retry smaller later
      orders.push({ side: 'buy', symbol: candidate.symbol, notional_quote_units: BigInt(spend), max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashAvailable -= spend;
    }

    if (rotating) {
      nextRebalance = state.seq + REBALANCE_EVERY;
      if (orders.some((o) => o.side === 'sell')) buyBar = state.seq + 1;
    } else if (forcedExit.size > 0) {
      buyBar = state.seq + 1; // redeploy stopped-out cash into the current targets tomorrow-bar
    }

    // Pacing: guarantee the trade-count guardrail even if the market never gives a signal.
    // The scored window is 72 bars; from bar 44, if fills are behind pace, force one small
    // rotation trade per bar (sell the smallest holding, or buy the best scorer not held).
    const tradesShort = MIN_TRADES + 2 - filledTrades;
    if (orders.length === 0 && tradesShort > 0 && state.seq >= 72 - tradesShort * 3) {
      const held = [...state.positions.entries()]
        .map(([symbol, p]) => ({ symbol, qty: p.qty, value: Number(state.value(symbol, p.qty)) }))
        .sort((a, b) => a.value - b.value);
      const bestNotHeld = scored.find((s) => !state.positions.has(s.symbol));
      if (held.length > 0 && (bestNotHeld === undefined || state.seq % 2 === 0)) {
        orders.push({ side: 'sell', symbol: held[0]!.symbol, qty: held[0]!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (bestNotHeld !== undefined && cashAvailable >= minNotional) {
        const spend = Math.floor(Math.min(equity * 0.03, cashAvailable));
        if (spend >= minNotional) {
          orders.push({ side: 'buy', symbol: bestNotHeld.symbol, notional_quote_units: BigInt(spend), max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
