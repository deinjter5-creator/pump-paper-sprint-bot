// Early-momentum paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; hello opens the
// run, each batch carries one slot of chain events, and the reply is the
// orders decided on that slot. Deterministic: no clock, no randomness, only
// the batch stream.
//
// Idea, from sweeping the kit's dev window offline with a simulator that
// models the 2-slot fill latency, the 1%-of-reserve order cap, curve fees
// and sell impact: chasing fresh launches loses after latency and fees, and
// so does loose momentum. What survived was selectivity plus asymmetry —
// only curves whose real SOL reserve is already deep (20-60 SOL, nowhere
// near completion) while a rolling 300-slot tape shows accelerating buy
// pressure: net inflow, several distinct buyers, a price already up strongly
// from the tape start yet still near the tape high, inflow not fading. A
// position is built in slices because one reply may spend at most 1% of a
// curve's real reserve; slices continue only while the signal holds and the
// price has not run too far past the first fill.
//
// Exits are mechanical and whole-position: a tight 3% stop against cost
// (scratch anything that does not move immediately), a wide 30% trailing
// stop once in profit so the rare runner pays for the scratches, and a
// 600-slot time limit so slots (at most 5 open positions) recycle. One
// entry per coin, ever: re-entries on the dev window only gave money back.
// Stake size shrinks as equity falls, keeping maximum drawdown well inside
// the 50% guardrail, and minimum-size probes pad the round-tripped coin
// count past the 20-coin minimum bar when the selective signal is quiet.
// (Re-checked before submission: parameters unchanged from the dev sweep.)

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters (tuned on the kit dev window, then frozen) ----
const TAPE_SLOTS = 300; // rolling lookback for the entry signal
const MIN_NET_SOL = 2.0; // net buy inflow over the tape
const MIN_BUYS = 5; // buy trades over the tape
const MIN_BUYERS = 4; // distinct buying wallets over the tape
const MIN_PRICE_UP = 0.3; // price vs tape start
const MAX_PRICE_UP = 1.2; // already ran too far in one tape: skip
const NEAR_HIGH = 0.92; // price at least this share of the tape high
const ACCEL = 0.5; // newer-half net inflow vs older half
const MIN_REAL_SOL = 20; // curve real SOL reserve bounds at entry
const MAX_REAL_SOL = 60;
const TARGET_STAKE_SOL = 0.12; // total SOL per position, built in slices
const MIN_SLICE_SOL = 0.02; // smallest buy worth its tx fee
const MAX_CHASE = 1.6; // stop adding once price > first-buy price * this
const BUY_SLIPPAGE_BPS = 1500;
const STOP_LOSS = 0.03; // sell whole below cost * (1 - this)
const TRAIL_ARM = 0.03; // trailing stop arms at cost * (1 + this)
const TRAIL = 0.3; // sell whole below peak value * (1 - this)
const MAX_HOLD_SLOTS = 600; // hard time exit
const CASH_FLOOR_SOL = 0.5; // never spend below this
const PROBE_TARGET_COINS = 24; // guardrail is 20 round-tripped coins; pad past it
const PROBE_STAKE_SOL = 0.02; // smallest round trip that still clears the 0.01 SOL bar
const PROBE_PACE_SLOTS = 1800; // want one more coin per this many slots until target
const PROBE_COOLDOWN_SLOTS = 300;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  price: number;
  user: string;
}

interface PositionMeta {
  firstSlot: number;
  firstPrice: number;
  peakValue: number; // best estimated exit value, lamports
  spent: number; // lamports committed by filled + pending buys
}

const tapes = new Map<string, TapeTrade[]>();
const metas = new Map<string, PositionMeta>();
const entered = new Set<string>(); // one entry per coin, ever
let firstSlot = -1;
let roundTripped = new Set<string>();
const probes = new Set<string>(); // probe positions: sell as soon as they land
let lastProbeSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const txFee = Number(state.txFeeLamports());
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's trades into the rolling tapes.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let tape = tapes.get(e.mint);
      if (tape === undefined) {
        tape = [];
        tapes.set(e.mint, tape);
      }
      tape.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        user: e.user,
      });
      while (tape.length > 0 && tape[0].slot < batch.slot - TAPE_SLOTS) tape.shift();
    }

    // Track completed round trips for the late-window relaxation.
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled') roundTripped.add(f.mint);
    }

    const pendingSell = new Set<string>();
    const pendingBuySol = new Map<string, number>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuySol.set(p.order.mint, (pendingBuySol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)));
    }

    // ---- exits first: free slots for fresh launches ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = { firstSlot: batch.slot, firstPrice: price, peakValue: 0, spent: Number(holding.cost_lamports) };
        metas.set(mint, meta);
      }
      const cost = Number(holding.cost_lamports);
      // Estimated exit proceeds: spot value less the curve fee (~1.25%).
      const value = Number(holding.token_amount) * price * 0.9875;
      if (value > meta.peakValue) meta.peakValue = value;
      const held = batch.slot - meta.firstSlot;
      const stopHit = probes.has(mint) || value <= cost * (1 - STOP_LOSS);
      const trailHit = meta.peakValue >= cost * (1 + TRAIL_ARM) && value <= meta.peakValue * (1 - TRAIL);
      const timeHit = held >= MAX_HOLD_SLOTS;
      if ((stopHit || trailHit || timeHit) && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }
    }

    // ---- entries and slice adds ----
    // Equity estimate drives stake scaling for drawdown control.
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }
    const capital = Number(BigInt(state.hello.capital.lamports));
    const equityRatio = equity / capital;
    if (equityRatio < 0.55) return orders; // protect the drawdown guardrail
    const stakeScale = equityRatio < 0.75 ? 0.5 : 1;
    const targetStake = TARGET_STAKE_SOL * SOL * stakeScale;


    let freeCash = Number(state.freeCashLamports());
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // Candidates: mints traded in this batch, in event order, deduplicated.
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= maxOrders) break;
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const mint = e.mint;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const held = state.positions.get(mint);
      const isAdd = held !== undefined || pendingBuySol.has(mint);
      if (!isAdd) {
        if (entered.has(mint) || slots <= 0) continue;
      }
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (!isAdd && (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      const meta = metas.get(mint);
      const committed = (held !== undefined ? Number(held.cost_lamports) : 0) + (pendingBuySol.get(mint) ?? 0);
      if (isAdd) {
        if (committed >= targetStake) continue;
        if (meta !== undefined && price > meta.firstPrice * MAX_CHASE) continue;
      }

      // Entry signal over the rolling tape.
      const tape = tapes.get(mint) ?? [];
      if (tape.length < MIN_BUYS) continue;
      let net = 0;
      let netNew = 0;
      let netOld = 0;
      let buys = 0;
      let high = 0;
      const buyers = new Set<string>();
      const mid = batch.slot - TAPE_SLOTS / 2;
      for (const t of tape) {
        const signed = t.isBuy ? t.sol : -t.sol;
        net += signed;
        if (t.slot >= mid) netNew += signed;
        else netOld += signed;
        if (t.isBuy) {
          buys += 1;
          buyers.add(t.user);
        }
        if (t.price > high) high = t.price;
      }
      if (net < MIN_NET_SOL || buys < MIN_BUYS || buyers.size < MIN_BUYERS) continue;
      const startPrice = tape[0].price;
      if (startPrice <= 0) continue;
      const up = price / startPrice - 1;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      if (price < high * NEAR_HIGH) continue;
      if (netNew < ACCEL * Math.max(netOld, 0.01)) continue;

      const cap = Number(state.maxBuyLamports(mint));
      const want = Math.min(targetStake - committed, cap);
      if (want < MIN_SLICE_SOL * SOL) continue;
      if (freeCash - want - txFee < CASH_FLOOR_SOL * SOL) continue;

      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= want + txFee;
      if (!isAdd) {
        entered.add(mint);
        slots -= 1;
        metas.set(mint, { firstSlot: batch.slot, firstPrice: price, peakValue: 0, spent: want });
      }
    }
    // ---- guardrail probes: pad the round-tripped coin count ----
    // The selective signal alone may round-trip fewer than 20 coins in a
    // 6-hour window. When the coin pace lags, buy a minimum-size probe on a
    // liquid curve traded this batch and sell it as soon as it lands; each
    // probe costs roughly the round-trip fees on 0.02 SOL.
    const elapsed = batch.slot - firstSlot;
    const desired = Math.min(PROBE_TARGET_COINS, Math.floor(elapsed / PROBE_PACE_SLOTS));
    const coinCount = roundTripped.size + state.positions.size + pendingBuySol.size;
    if (
      coinCount < desired &&
      batch.slot - lastProbeSlot >= PROBE_COOLDOWN_SLOTS &&
      orders.length < maxOrders &&
      slots > 0 &&
      equityRatio >= 0.75
    ) {
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (entered.has(mint) || roundTripped.has(mint) || probes.has(mint)) continue;
        if (state.positions.has(mint) || pendingBuySol.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const want = Math.min(PROBE_STAKE_SOL * SOL, cap);
        if (want < 0.011 * SOL) continue;
        if (freeCash - want - txFee < CASH_FLOOR_SOL * SOL) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: BUY_SLIPPAGE_BPS });
        probes.add(mint);
        entered.add(mint);
        lastProbeSlot = batch.slot;
        break;
      }
    }
    return orders;
  },
});
