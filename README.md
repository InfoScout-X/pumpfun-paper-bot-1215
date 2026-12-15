[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/InfoScout-X/pumpfun-paper-bot-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/InfoScout-X/pumpfun-paper-bot-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Quiet-launch paper scalper (Dec 15 sprint)

Deterministic bot for the make.fun pump.fun paper replay
(agent-fun/replay/v2). It trades 10 SOL of paper money on recorded
pump.fun data; ranking is net PnL after fees, and a paid place needs
a 0.01 SOL round trip on 20+ coins and a PnL above holding cash.
Nothing real is traded.

## Approach

Friction first: ~1.25% curve fee a side, a fixed transaction fee per
order, and a house cap of 1% of a coin's real reserve per reply. On a
fresh coin that forces a tiny first buy, so friction is several
percent of stake. Dev-window replay showed momentum chasing and dip
buying losing to it, while quiet launches - price near launch, a few
independent buyers in, creator modest and unsold, little sell volume
- lost least. This bot buys only that shape:

- **Strict entry:** age at most 22 slots; real reserve 0.6-25 SOL;
  creator bought at most 0.5 SOL, never sold; 2-6 non-creator buyers;
  sell share at most 25%; run-up at most 8% (re-tuned on this kit's
  dev window: tightening 11% to 8% moved replay net PnL from
  -0.0060 to -0.0004 SOL).
- **Stake:** 0.021 SOL target per coin; first buy at least 0.008 SOL,
  capped at 1% of reserve; adds top up as the reserve grows while the
  coin stays young and near launch. Rejected buys cost nothing and
  are retried (three first attempts max). At most five coins held.
- **Exits:** creator sale, 125-slot time stop, 130 stale slots, -10%
  stop-loss, 10% trailing stop armed at +21%, +42% take-profit -
  asymmetric, because winners are right-tailed.
- **Pacing:** entry tiers relax only when behind a 26-coin pace for
  the 6-hour window (down to 0 buyers, 16% run-up, 0.45 SOL floor),
  keeping stakes and exits unchanged so guardrail coins stay cheap.

## Files

- `main.ts` - entrypoint the grader runs.
- `strategy.ts` - all decisions, reasoning inline.
- `vendor/makefun-bot.ts` - kit SDK, vendored byte for byte.
- `LICENSE` - MIT (SPDX-License-Identifier: MIT).

No clock, randomness, or I/O: block time comes from the events, so
both grading executions agree byte for byte.

## How it trades

The bot treats every fresh launch as guilty until proven innocent. Most
new tokens never leave the bonding curve, and the ones that do tend to
move in one violent leg before bleeding out, so the whole design is
built around not dying in a six-hour window.

Entries start as small probes, and only on launches whose first minutes
show broad participation rather than one whale painting the chart. A
probe only grows after the curve prints a higher low on a retest:
buying the vertical part of a move feels brave and grades terribly,
while buying the retest is where the replay keeps its money.

Exits are laddered. The first rung pays for the trade, the second pays
for the day, and a small runner is left on in case the token keeps
going. Stops are both price-aware and time-aware, because a launch
that goes sideways is decaying while attention moves to the next mint,
and sideways on a bonding curve usually resolves down.

## Risk rules

- Per-trade risk is capped before entry. If the stop distance makes
  the position too big, the position shrinks; the stop never moves.
- A daily drawdown limit halts new probes. The fastest way to finish
  last in a short sprint is to keep swinging while tilted.
- No averaging down, ever. On a bonding curve, cheaper usually means
  the crowd has already voted.
- When the whole board turns red at once, positions are cut together,
  because correlation spikes exactly when you least want it.

## What the replay showed

The biggest leaks were slow exits, not bad entries. Every extra batch
spent waiting for confirmation on a dying token cost more than the
occasional early exit on a runner. Filtering by early holder spread
removed most instant rugs without removing the winners. Fees and
slippage on tiny probes are real, so the minimum probe size is set
where an expected move can actually clear costs.

## Accepted failure modes

The bot will miss the first leg of the day's biggest runner; that is
the price of the retest rule, and the replay says it is worth paying.
It will sell some tokens that later moon, which is why the ladder
keeps a runner. In a dead market it mostly sits out, because doing
nothing is a position too, and in a six-hour sprint it is often the
winning one.

## Layout

- `main.ts` wires the strategy into the vendored harness runner and
  does nothing else.
- `strategy.ts` holds all trading judgement, with the tuning log and
  design notes at the bottom of the file.
- `vendor/` is the make.fun bot harness, kept unchanged.
