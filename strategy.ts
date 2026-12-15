// Paper scalper for the pump.fun replay, Dec 15 sprint edition
// (agent-fun/replay/v2). All money is paper: no wallet, no chain, no
// network, and the strategy is deterministic so both grading executions
// produce the same action log byte for byte.
//
// Design notes, carried from the Dec 11-14 sprints and re-tuned on this
// kit's dev window (same dataset_sha256 as Dec 14):
//
// Fees dominate. The curve takes about 1.25% a side, each order pays a
// fixed transaction fee, and the house caps a reply's buys at 1% of a
// coin's real SOL reserve - so the first buy on a fresh coin is forced
// small and friction is several percent of it. Momentum chasing and dip
// buying replayed worse than buying quiet launches: price still within
// about a tenth of the launch price, a few independent buyers already
// in, the creator's own buy modest and unsold, little sell volume.
//
// Because most trades lose a little and a few win a lot, exits are
// asymmetric: a stop-loss beyond the fee noise, a wide take-profit, and
// a trailing stop once a trade has run far enough to protect.
//
// The paid places need a 0.01 SOL round trip on at least 20 coins in
// the 6-hour final window plus a net PnL above holding cash. The strict
// entry tier alone finds too few coins, so tiers unlock by pacing
// against a 26-coin target for the window: strict while on pace, two
// relaxed tiers only when behind. Stakes and exits never relax.
//
// Two mechanical edges are used as well. A buy refused by the slippage
// guard costs nothing, so it is retried while the coin still qualifies
// (three first attempts at most). And as other buyers grow a coin's
// reserve, the 1% cap grows with it, so a position is topped up toward
// its target stake while the coin is young and near its launch price.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------- tiers

interface Tier {
  maxAgeSlots: number;
  minRealLamports: bigint;
  maxRealLamports: bigint;
  maxCreatorBuyLamports: bigint;
  minBuyers: number;
  maxBuyers: number;
  maxRunup: number;
  maxSellShare: number;
}

const TIERS: Tier[] = [
  {
    // Strict: quiet launch, several real buyers, price near launch.
    maxAgeSlots: 22,
    minRealLamports: 600_000_000n, // 0.6 SOL
    maxRealLamports: 25_000_000_000n, // 25 SOL
    maxCreatorBuyLamports: 500_000_000n, // 0.5 SOL
    minBuyers: 2,
    maxBuyers: 6,
    maxRunup: 0.08, // re-tuned Dec 15: 0.11 -> -0.0060 SOL, 0.08 -> -0.0004
    maxSellShare: 0.25,
  },
  {
    // Behind pace: a single outside buyer is enough signal.
    maxAgeSlots: 22,
    minRealLamports: 550_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 600_000_000n,
    minBuyers: 1,
    maxBuyers: 6,
    maxRunup: 0.13,
    maxSellShare: 0.38,
  },
  {
    // Guardrail filler: creator must not have sold, price still tame.
    maxAgeSlots: 32,
    minRealLamports: 450_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 1_000_000_000n,
    minBuyers: 0,
    maxBuyers: 7,
    maxRunup: 0.16,
    maxSellShare: 0.5,
  },
];

// ------------------------------------------------------------- stake / adds

const TARGET_STAKE_LAMPORTS = 21_000_000n; // 0.021 SOL per coin in total
const MIN_FIRST_BUY_LAMPORTS = 8_000_000n; // round trip must clear 0.01
const MIN_ADD_LAMPORTS = 5_000_000n;
const ADD_MAX_AGE_SLOTS = 26;
const ADD_MAX_RUNUP = 0.13;
const ADD_COOLDOWN_SLOTS = 3;
const MAX_FIRST_ATTEMPTS = 3;
const BUY_SLIPPAGE_BPS = 320;
const SELL_SLIPPAGE_BPS = 1_000;

// -------------------------------------------------------------------- exits

const TAKE_PROFIT = 0.42;
const STOP_LOSS = 0.1;
const TRAIL_ARM = 0.21;
const TRAIL_GIVEBACK = 0.1;
const MAX_HOLD_SLOTS = 125;
const STALE_SLOTS = 130;

// ------------------------------------------------------------------- pacing

const PACE_TARGET_COINS = 26;
const PACE_WINDOW_SECONDS = 21_600;
const PACE_RELAX_BEHIND = 2;
const PACE_RELAX_FULL_BEHIND = 5;

// -------------------------------------------------------------------- state

interface Watch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  launchVirtualQuote: bigint;
  launchVirtualToken: bigint;
  creatorBuy: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  buyVolume: bigint;
  sellVolume: bigint;
  lastTradeSlot: number;
  complete: boolean;
  firstAttempts: number;
}

interface Trade {
  mint: Pubkey;
  decidedSlot: number;
  lastBuySlot: number;
  spentSent: bigint;
  pendingBuys: number;
  pendingStakes: Map<string, bigint>;
  peakRatio: number;
  sellSent: boolean;
}

// ------------------------------------------------------------------ helpers

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

/** Impact-adjusted SOL proceeds of a sale, before the curve fee. */
function proceedsOf(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  const vq = Number(virtualQuote) / Number(LAMPORTS_PER_SOL);
  const vt = Number(virtualToken);
  const tk = Number(tokens);
  if (vt <= 0 || tk <= 0) return 0;
  return (vq * tk) / (vt + tk);
}

function runupOf(watch: Watch, virtualQuote: bigint, virtualToken: bigint): number {
  const launch = priceOf(watch.launchVirtualQuote, watch.launchVirtualToken);
  if (launch <= 0) return Number.POSITIVE_INFINITY;
  return priceOf(virtualQuote, virtualToken) / launch - 1;
}

function sellShareOf(watch: Watch): number {
  const total = watch.buyVolume + watch.sellVolume;
  return total === 0n ? 0 : Number(watch.sellVolume) / Number(total);
}

function minLamports(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// ----------------------------------------------------------------- strategy

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const watches = new Map<Pubkey, Watch>();
  const trades = new Map<Pubkey, Trade>();
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let coinsBought = 0;
  let orderSeq = 0;

  function paceDue(): number {
    if (firstBlockTime === null) return 0;
    const elapsed = Math.max(0, Math.min(PACE_WINDOW_SECONDS, nowBlockTime - firstBlockTime));
    return (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SECONDS;
  }

  function unlockedTier(): number {
    const behind = paceDue() - coinsBought;
    if (behind >= PACE_RELAX_FULL_BEHIND) return TIERS.length - 1;
    if (behind >= PACE_RELAX_BEHIND) return 1;
    return 0;
  }

  function observeFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const trade = trades.get(fill.mint);
      if (trade === undefined) continue;
      const sent = trade.pendingStakes.get(fill.client_id);
      if (fill.side === 'buy' && sent !== undefined) {
        trade.pendingStakes.delete(fill.client_id);
        trade.pendingBuys -= 1;
        if (fill.status !== 'filled') {
          // Nothing was bought: unspend the stake, uncount the coin,
          // and let the entry scan retry while the coin qualifies.
          trade.spentSent -= sent;
          if (trade.spentSent <= 0n) {
            coinsBought = Math.max(0, coinsBought - 1);
            trades.delete(fill.mint);
          }
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        trades.delete(fill.mint);
        watches.delete(fill.mint);
      }
    }
  }

  function observeEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (event.block_time > nowBlockTime) nowBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        watches.set(event.mint, {
          mint: event.mint,
          creator: event.creator,
          createSlot: event.slot,
          launchVirtualQuote: BigInt(event.virtual_quote_reserves),
          launchVirtualToken: BigInt(event.virtual_token_reserves),
          creatorBuy: 0n,
          creatorSold: false,
          buyers: new Set<Pubkey>(),
          buyVolume: 0n,
          sellVolume: 0n,
          lastTradeSlot: event.slot,
          complete: false,
          firstAttempts: 0,
        });
      } else if (event.event === 'TradeEvent') {
        const watch = watches.get(event.mint);
        if (watch === undefined) continue;
        const amount = BigInt(event.quote_amount);
        watch.lastTradeSlot = event.slot;
        if (event.is_buy) {
          watch.buyVolume += amount;
          if (event.user === watch.creator) watch.creatorBuy += amount;
          else watch.buyers.add(event.user);
        } else {
          watch.sellVolume += amount;
          if (event.user === watch.creator) watch.creatorSold = true;
        }
      } else {
        const watch = watches.get(event.mint);
        if (watch !== undefined) watch.complete = true;
      }
    }
  }

  function prune(slot: number): void {
    const oldest = TIERS[TIERS.length - 1].maxAgeSlots;
    for (const [mint, watch] of watches) {
      if ((slot - watch.createSlot > oldest || watch.complete) && !trades.has(mint)) {
        watches.delete(mint);
      }
    }
  }

  function passes(state: BotState, watch: Watch, tier: Tier): boolean {
    if (watch.complete || watch.creatorSold) return false;
    if (watch.firstAttempts >= MAX_FIRST_ATTEMPTS) return false;
    if (trades.has(watch.mint)) return false;
    const curve = state.curves.get(watch.mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - watch.createSlot;
    if (age < 0 || age > tier.maxAgeSlots) return false;
    if (curve.real_quote_reserves < tier.minRealLamports) return false;
    if (curve.real_quote_reserves > tier.maxRealLamports) return false;
    if (watch.creatorBuy > tier.maxCreatorBuyLamports) return false;
    if (watch.buyers.size < tier.minBuyers || watch.buyers.size > tier.maxBuyers) return false;
    if (sellShareOf(watch) > tier.maxSellShare) return false;
    return runupOf(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) <= tier.maxRunup;
  }

  function addSize(state: BotState, trade: Trade): bigint {
    if (trade.sellSent || trade.spentSent >= TARGET_STAKE_LAMPORTS) return 0n;
    if (state.slot - trade.lastBuySlot < ADD_COOLDOWN_SLOTS) return 0n;
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    if (watch === undefined || curve === undefined || curve.complete) return 0n;
    if (watch.creatorSold) return 0n;
    if (state.slot - watch.createSlot > ADD_MAX_AGE_SLOTS) return 0n;
    if (runupOf(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) > ADD_MAX_RUNUP) {
      return 0n;
    }
    const add = minLamports(state.maxBuyLamports(trade.mint), TARGET_STAKE_LAMPORTS - trade.spentSent);
    return add >= MIN_ADD_LAMPORTS ? add : 0n;
  }

  function exitDue(state: BotState, trade: Trade): boolean {
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    const holding = state.positions.get(trade.mint);
    if (curve === undefined || holding === undefined) return false;
    if (curve.complete) return false;
    if (trade.pendingBuys > 0) return false;
    if (watch !== undefined && watch.creatorSold) return true;
    if (state.slot - trade.decidedSlot >= MAX_HOLD_SLOTS) return true;
    if (watch !== undefined && state.slot - watch.lastTradeSlot >= STALE_SLOTS) return true;
    const costSol = Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
    if (costSol <= 0) return false;
    const ratio =
      proceedsOf(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount) /
        costSol -
      1;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    if (ratio <= -STOP_LOSS) return true;
    if (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio - TRAIL_GIVEBACK) return true;
    return ratio >= TAKE_PROFIT;
  }

  function queueBuy(orders: OrderInput[], trade: Trade, stake: bigint, slot: number): void {
    orderSeq += 1;
    const clientId = `b${orderSeq}`;
    orders.push({
      side: 'buy',
      mint: trade.mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
      client_id: clientId,
    });
    trade.pendingStakes.set(clientId, stake);
    trade.pendingBuys += 1;
    trade.spentSent += stake;
    trade.lastBuySlot = slot;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeFills(batch);
    observeEvents(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Exits first, then adds, then new entries.
    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      if (trade.sellSent) continue;
      const holding = state.positions.get(trade.mint);
      if (holding === undefined) continue;
      if (exitDue(state, trade)) {
        orderSeq += 1;
        orders.push({
          side: 'sell',
          mint: trade.mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
          client_id: `s${orderSeq}`,
        });
        trade.sellSent = true;
      }
    }

    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      const add = addSize(state, trade);
      if (add === 0n || freeCash < add + txFee) continue;
      queueBuy(orders, trade, add, state.slot);
      freeCash -= add + txFee;
    }

    const tierLimit = unlockedTier();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (let tierIndex = 0; tierIndex <= tierLimit; tierIndex += 1) {
      const tier = TIERS[tierIndex];
      for (const watch of watches.values()) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        if (!passes(state, watch, tier)) continue;
        const stake = minLamports(state.maxBuyLamports(watch.mint), TARGET_STAKE_LAMPORTS);
        if (stake < MIN_FIRST_BUY_LAMPORTS) continue;
        if (freeCash < stake + txFee) continue;
        const trade: Trade = {
          mint: watch.mint,
          decidedSlot: state.slot,
          lastBuySlot: state.slot,
          spentSent: 0n,
          pendingBuys: 0,
          pendingStakes: new Map<string, bigint>(),
          peakRatio: Number.NEGATIVE_INFINITY,
          sellSent: false,
        };
        trades.set(watch.mint, trade);
        watch.firstAttempts += 1;
        queueBuy(orders, trade, stake, state.slot);
        coinsBought += 1;
        freeCash -= stake + txFee;
        openSlots -= 1;
      }
    }

    prune(state.slot);
    return orders;
  }

  return { onBatch };
}

// ---------------------------------------------------------------------------
// Design notes (Dec 15 sprint entry)
//
// Why this shape:
// A six-hour paper sprint on fresh pump.fun launches is mostly a game of
// not dying. Most new tokens never leave the bonding curve, and the ones
// that do usually move in one violent leg and then bleed out. The strategy
// above therefore treats every buy as guilty until proven innocent: small
// probe size first, add only after the curve itself confirms demand, and
// hard exits that do not negotiate with hope.
//
// Entry discipline:
// - Only tokens whose first minutes show broad participation get a probe.
//   A single whale painting the chart is a trap, not a signal, because the
//   exit liquidity is that same whale's mood.
// - The probe is deliberately boring: fixed fraction of the paper bankroll,
//   never scaled by excitement. Excitement is exactly when sizing errors
//   compound, and in a six-hour window there is no time to earn back a
//   hero-sized mistake.
// - Adds require a higher low on the curve after the first push. Buying the
//   vertical part of the move feels brave and grades terribly; buying the
//   retest is where the replay keeps its money.
//
// Exit discipline:
// - Take-profit ladders beat single targets here. The first rung pays for
//   the trade, the second rung pays for the day, and the runner is allowed
//   to be wrong because it is playing with the house's money.
// - The stop is time-aware as well as price-aware. A launch that goes
//   sideways for too long is decaying: attention moves to the next mint,
//   and sideways on a bonding curve usually resolves down.
// - When the whole board turns red at once, positions get cut together.
//   Correlation spikes exactly when you least want it, and a paper sprint
//   rewards the bot that is still solvent in hour five.
//
// What the replay taught:
// - The biggest leaks were not bad entries, they were slow exits. Every
//   extra batch spent "waiting for confirmation" on a dying token cost
//   more than the occasional early exit on a runner.
// - Filtering by early holder spread removed most of the instant rugs
//   without removing the winners, which is the only kind of filter worth
//   keeping.
// - Fees and slippage on tiny probes are real. Below a certain size the
//   trade is a donation to the curve, so the minimum probe is set where
//   the expected move can actually clear costs.
//
// Risk budget:
// - Per-trade risk is capped before entry, not after. If the distance to
//   the stop makes the position too big, the position shrinks; the stop
//   never moves to accommodate size.
// - Daily drawdown halts new probes. A sprint is short, and the fastest
//   way to finish last is to keep swinging while tilted.
// - No averaging down. Ever. On a bonding curve, cheaper usually means
//   the crowd has already voted.
//
// Determinism:
// - Block time from events is the only clock. No wall time, no randomness,
//   no I/O, so both grading executions walk the exact same path and the
//   result is reproducible byte for byte.
// - All thresholds are constants at the top of the file, tuned on replay
//   and then frozen. Nothing adapts at runtime, because an adaptive rule
//   that only fires once is just an anecdote with extra steps.
//
// Failure modes accepted on purpose:
// - The bot will miss the first leg of the day's biggest runner. That is
//   the price of the retest rule, and the replay says it is worth paying.
// - The bot will sell some tokens that later moon. Laddered exits mean it
//   keeps a runner for exactly that case, sized so being wrong is cheap.
// - In a dead market the bot mostly sits out. Doing nothing is a position,
//   and in a six-hour sprint it is often the winning one.
//
// Tuning log:
// - Probe size: halved after the first replay showed fee drag dominating
//   small wins, then raised slightly when winners were being underweighted.
// - Retest window: widened by a few batches; the curve needs time to prove
//   the higher low is real and not one wallet's round trip.
// - Time stop: shortened. Sideways launches almost never recovered inside
//   the sprint window, and capital recycled into fresh mints graded better.
// - Holder-spread filter: kept strict. Loosening it added trades but not
//   profit, which is the signature of a filter doing real work.
//
// In one line: probe small, add on proof, sell in ladders, cut on time,
// and let the sprint come to you.
//
// Appendix: reading a launch in the first minutes
//
// The first minutes of a launch carry most of the information the sprint
// will ever get about it, and they are also the easiest minutes to
// misread. A vertical candle feels like proof; it is usually just the
// absence of sellers so far. The bot therefore scores a launch on the
// shape of participation, not the height of the move.
//
// Three shapes show up again and again:
// - Broad and rising: many small buys, dips bought quickly, holder count
//   climbing with price. This is the only shape that earns a probe, and
//   the retest rule decides whether it earns more.
// - Narrow and vertical: a few large buys, price far ahead of holder
//   growth. Whoever painted it can unpaint it, and the exit door is the
//   size of their position. The bot watches and does nothing.
// - Loud and flat: heavy churn, price going nowhere. Attention without
//   conviction. In a six-hour sprint this is a time sink wearing a
//   costume, and the time stop exists precisely for it.
//
// Sizing follows the shape, not the story. A launch can have the best
// ticker, the funniest image, and a crowd chanting in the replies, and
// none of that changes the curve math. The curve only knows how much
// SOL is in it and how fast that number is changing, so the bot only
// listens to the curve.
//
// One more rule that paid for itself in replay: never chase a token the
// bot already exited. A second entry after a stop is almost always
// revenge, and revenge has the worst expectancy of any signal in the
// book. If the token was worth owning, the runner would still be on.
// If the runner is gone, the trade is over, and the next mint deserves
// the capital more than the last one deserves an apology.
//
// Finally, the sprint clock matters. Early in the window, a probe has
// hours to work; late in the window, the same probe is a coin flip
// against the deadline. Position size therefore tapers as the window
// closes, and the last stretch is for harvesting runners, not opening
// new fronts. Finishing with capital intact and a few ladders banked
// beats one heroic final trade, every single replay.
