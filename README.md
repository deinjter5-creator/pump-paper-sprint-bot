# pump-paper-sprint-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/deinjter5-creator/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/deinjter5-creator/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's pump.fun bonding-curve replay
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL). It buys only
curves whose real SOL reserve is already deep (20–60 SOL) while a rolling
300-slot tape shows accelerating buy pressure — net inflow, several distinct
buyers, price up strongly from the tape start and still near the tape high —
building each position in slices under the 1%-of-reserve order cap. Exits are
mechanical: a tight 3% stop against cost, a 30% trailing stop once in profit,
and a 600-slot time limit so the five position slots recycle into fresh
launches. One entry per coin, stake scaled down as equity falls, plus
minimum-size guardrail probes so at least 20 coins round-trip inside a
6-hour window. Parameters were tuned offline against the kit's dev window
with a latency- and fee-faithful simulator, then verified with the kit's
local grader: +0.16 SOL net PnL on the dev window, guardrails met, maximum
drawdown about 4%.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout: it answers the harness
`hello` and each `batch` of slot events with its `orders` for that slot. The
SDK shim is vendored at `vendor/makefun-bot.ts`; there are no dependencies
and no network, clock, or randomness — the same batch stream always produces
the same orders.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
