# Polar Night SOL Hourly Sprint

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) [![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/qsc985/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) [![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/qsc985/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A trading bot for make.fun's `agent-fun/bars-replay/v1` harness on the hourly Solana bars
template (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL over three whole
UTC days (72 hourly bars, long only, no warm-up), against an equal-weight buy-and-hold baseline.

## Strategy

At hourly horizons these assets overreact and snap back more than they trend, so the bot buys
relative laggards instead of chasing the last few hours' winners:

1. **Seed** — on the first tradable bar it buys a small equal-weight starter basket (~25%
   invested), keeping some pace with buy-and-hold while evidence accumulates; the seven fills
   also cover most of the 8-trade guardrail.
2. **Score** — each asset gets a volatility-adjusted reversal score: the negative of its
   blended 6/14/28-bar return divided by realised volatility, plus a trend term (close vs its
   EMA) so a dip above trend outranks a falling knife. An incumbent bonus adds hysteresis so a
   challenger must win clearly before the bot pays fees to switch.
3. **Rotate** — every 12 bars it holds the top 4 scorers, weights proportional to score^1.5,
   each capped at 24% (under the 25% weight cap). Total exposure follows the market regime
   (median 10-bar return and breadth): near-fully invested in a broad uptrend, about a third
   invested in a broad downtrend — beating buy-and-hold in a fall is mostly about not being
   there. An 8%-of-equity dead-band keeps turnover (and the 10 bps fee + 5 bps slippage each
   way) from eating the edge.
4. **Protect** — a −7% stop from cost and a trailing exit (down 9% from the peak close since
   entry, once up at least 5%) cut losers, with a 6-bar cooldown per stopped symbol. If
   portfolio drawdown passes 8%/12%, target exposure scales down further, keeping the 25%
   drawdown guardrail far away. Buys refuse to chase a >4% gap up and skip pools too thin for
   the size (modelled impact over 60 bps).
5. **Pace** — filled trades are counted from the fills feed; if the count is behind late in the
   window, small rotation trades are forced so a flat, signal-free market cannot leave the
   entry under the 8-trade guardrail.

The bot is fully deterministic: no clock, no randomness, no environment, no network — the two
grading runs produce byte-identical action logs.

On the kit's public dev window (136 hourly bars, mostly falling), a local replay with the
harness's fee/slippage/impact model lost about $467 vs buy-and-hold's −$858, and beat
buy-and-hold in 7 of 9 overlapping 72-bar sub-windows (average excess ≈ +$85 on $10,000, max
drawdown ≤ 5.6%, 25–33 trades per window).

## Run

```sh
node main.ts
```

It speaks the bars-replay protocol on stdin/stdout via the vendored shim in
`vendor/makefun-bars.ts` (byte-identical copy of the kit SDK). Requires Node 22+ (erasable
TypeScript, no build step, no dependencies).

## License

MIT — see [LICENSE](LICENSE).
