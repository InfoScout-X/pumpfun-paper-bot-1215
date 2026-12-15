// Paper-replay entrypoint for the Dec 15 sprint.
//
// The house grader runs `node /bot/main.ts`, sends a hello (10 SOL paper
// capital, position/order caps, fees, 2-slot latency), then one batch per
// slot carrying Create/Trade/Complete events, marks, and fills, and reads
// back a list of paper orders per batch. Everything is simulated: this
// bot holds no wallet and makes no network calls.
//
// Wiring only - the vendored SDK shim in vendor/makefun-bot.ts (copied
// byte for byte from the kit) handles the protocol, strategy.ts decides.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});

// Entrypoint notes
//
// This file stays thin on purpose. All of the trading judgement lives in
// strategy.ts, and everything about talking to the harness lives in the
// vendored runner. The entrypoint only wires the two together, which keeps
// the surface that can break at grading time as small as possible.
//
// Why a single callback:
// The harness delivers events in batches, and the strategy answers each
// batch with orders. One callback means one place where state crosses the
// boundary, so there is no hidden second channel for orders to leak
// through and no ordering ambiguity between competing handlers.
//
// State ownership:
// The strategy owns its positions, its risk budget, and its memory of each
// token it has touched. The harness owns the ledger. Neither reaches into
// the other: the strategy reads the state snapshot it is handed and
// returns intentions, and the harness decides what actually fills. That
// split is what makes the replay honest, because the same intentions meet
// the same fills in both grading runs.
//
// Determinism contract:
// Nothing here reads the wall clock, rolls dice, or touches the network or
// disk. Time comes from block timestamps inside the events themselves.
// Given the same event stream, this process makes the same decisions in
// the same order, every time, which is the whole point of a paper sprint:
// the grade should measure the strategy, not the machine it ran on.
//
// Failure posture:
// If a batch arrives malformed or a token's data is incomplete, the
// strategy's answer is to do nothing with that token rather than guess.
// In a six-hour window, a skipped trade costs a little upside; a guessed
// trade can cost the bankroll. The bias is deliberate and it is priced
// into the sizing rules in strategy.ts.
//
// What is intentionally not here:
// No configuration loading, no environment sniffing, no logging framework,
// no retry loops. The thresholds are constants in strategy.ts, frozen
// after replay tuning. Anything dynamic would be one more way for the two
// grading executions to disagree with each other.
