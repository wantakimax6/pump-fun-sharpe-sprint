[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/wantakimax6/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/wantakimax6/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# CrowdRide — Pump.fun Sharpe Sprint

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun. It trades 10 SOL of paper money on a 6-hour pump.fun forward replay; places go by **hourly Sharpe ratio**, best first — steady, low-volatility gains beat wild returns.

## The idea

Blindly buying new pump.fun coins loses about 3–5% a trade, and dip-buying loses more — but coins whose opening tape shows a real crowd within their first seconds win about a quarter of the time:

- at least **12 distinct buyers**, **8 SOL of net inflow**, **6 SOL of real reserve**
- no single wallet dominating the buys (top buyer ≤ 45% of buy SOL)
- price still within **50% of its create price** (enter before the big pump, not after it)

The buy **never chases the spike**: it waits for a **pullback of at least 10%** off the fresh-window high, because a buy decided on the spike fills two slots later, above the decision price.

Exits are fast, because when a pump.fun coin turns it gaps down 20–40% within seconds:

- **40% take-profit** locks the mid-sized winners before the crash gives the gain back
- **12% trailing stop** (armed at +3%) rides the rest
- **12% stop-loss** cuts the losers
- **600-slot time limit** (≈ 4 minutes)

One small buy per coin (0.1 SOL), never pyramided; at most 5 open positions, 0.5 SOL total exposure. Small guardrail probes keep the run above the minimum bar (round trips of at least 0.01 SOL on at least 20 distinct coins) if the main strategy ever lags its pace.

## Files

- `main.ts` — entrypoint: wires the strategy to the kit's `agent-fun/replay/v2` protocol shim on stdin/stdout.
- `strategy.ts` — the CrowdRide strategy, written fresh for this entry.
- `vendor/makefun-bot.ts` — the kit's protocol SDK shim, copied unchanged.

## Run

```sh
node main.ts   # reads hello/batch/done JSON lines on stdin, writes one reply per batch on stdout
```

Node 22+. No dependencies, no network, no clock, no randomness — the two graded executions produce byte-identical action logs.

## Backtest (dev dataset, 24 h window, local replay engine)

| Window | Net PnL | Hourly Sharpe | Coins | Trips | Max drawdown |
|---|---|---|---|---|---|
| 6 h slice 1 | +0.014 SOL | +0.09 | 28 | 31 | 0.5% |
| 6 h slice 2 | −0.136 SOL | −0.85 | 28 | 32 | 1.5% |
| 6 h slice 3 | −0.152 SOL | −1.03 | 25 | 30 | 1.7% |
| 6 h slice 4 | −0.055 SOL | −0.33 | 32 | 32 | 1.2% |
| **Mean (16 runs, 4 fail draws)** | **−0.083 SOL / 6 h** | **−0.54** | **25–32** | **30–32** | **≤ 1.9%** |
| Full 24 h | −0.26 to −0.30 SOL | −0.42 | 70–71 | 73–74 | 3.3–3.7% |
| 2× fees stress | −0.120 SOL / 6 h | −0.74 | — | — | — |

Guardrails pass on every slice: 25–32 distinct coins (≥ 20 required), max drawdown ≤ 1.9% (≤ 50% allowed). The dev window is hard — every momentum variant tested loses a little on it — so this entry is tuned for the **smoothest, lowest-drawdown** version of the strategy: one of the four slices is positive, and the final 6-hour window is a fresh draw.
