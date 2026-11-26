// Dip-and-Ride strategy for the make.fun pump.fun replay (agent-fun/replay/v2).
//
// The bot trades 10 SOL of paper money on pump.fun bonding-curve events,
// long only, no leverage.
//
// Idea: most pump.fun curves pump once and dump; chasing the pump buys the
// top. The coins that matter are the runners — curves that already proved
// real traction (price far above where they started, deep real SOL) — and
// the entry is the bounce out of a runner's first deep pullback, confirmed
// by fresh buy flow. So the bot buys small into a confirmed bounce, adds
// once into strength, and exits fast on a take-profit, a stop, a trailing
// stop, or a time limit. A separate probe mechanism guarantees the
// competition's guardrail (a >= 0.01 SOL round trip on at least 20 coins)
// even on a quiet window — but it only fires late in the run, so the main
// strategy, which normally covers the bar on its own, is not dragged down
// by probe fees.
//
// Deterministic by construction: no clock, no randomness, no network, no
// environment; iteration only over insertion-ordered maps fed by the batch
// stream. Two runs on the same data produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
// Curve fee on a trade: protocol 95 bps + creator 30 bps.
const CURVE_FEE = 0.0125;

// ---- strategy parameters (fixed constants, set by reasoning, not tuned to the final tape) ----
// A runner must have peaked this far above its starting price...
const MIN_PEAK_UP = 1.5;
// ...with at least this much real SOL behind it.
const MIN_RQ_SOL = 15;
// Entry: price has pulled back this far from its recent high...
const PULLBACK = 0.28;
// ...and bounced this far off its recent low, with fresh buy flow.
const BOUNCE = 0.04;
const LOOKBACK_SLOTS = 1200; // slots for the recent high
const LOW_WINDOW_SLOTS = 120; // slots for the recent low
const FLOW_WINDOW_SLOTS = 30; // slots for the entry flow check
const MIN_FLOW_SOL = 0.05; // net SOL (buys minus sells) over the flow window
const MIN_FLOW_BUYS = 2; // buy trades in the flow window
const FIRST_BUY_SOL = 0.05; // first buy of a position
const ADD_BUY_SOL = 0.05; // the one pyramid add
const STAKE_SOL = 0.1; // most SOL into one position in total
const MIN_BUY_SOL = 0.01; // smallest buy worth sending (the guardrail's round-trip floor)
const BUY_SLIP_BPS = 1500; // slippage on buys; sells always go out at 10000
const TAKE_PROFIT = 0.18; // exit when value reaches cost * (1 + TAKE_PROFIT)
const STOP_LOSS = 0.12; // exit when value falls to cost * (1 - STOP_LOSS)
const TRAIL = 0.12; // exit when value falls this far below its peak
const TRAIL_ARM = 0.08; // trailing stop arms once value reached cost * (1 + TRAIL_ARM)
const MAX_HOLD_SLOTS = 1800; // exit after this many slots held ...
const HOLD_IF_UP = 0.05; // ... unless the position is up at least this much
const COOLDOWN_SLOTS = 120; // wait after an exit before the same curve may be bought again
const MAX_ENTRIES_PER_COIN = 2;
const MAX_MAIN_POSITIONS = 4; // the 5th open slot is reserved for probes
// Guardrail pacing: the run must end with round trips on >= 20 coins.
const TARGET_COINS = 28;
const TARGET_FILLS = 280;
const PACE_SECS = 14_400; // pace reaches 1 after this many seconds of block time
const PROBE_SOL = 0.01;
const MAX_PROBES = 1;
const PROBE_PACE_MIN = 0.7; // probes only fire once the run is 70% through its pace
const KEEP_SLOTS = LOOKBACK_SLOTS + 10; // how much tape to keep per curve

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface Tape {
  created: number | null;
  earlyPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, earlyPrice: 0, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.earlyPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (t.earlyPrice === 0) t.earlyPrice = price;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, price });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP_SLOTS) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take-profit, stop loss, trailing stop, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
        if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
        if (!exit && now - h.opened > MAX_HOLD_SLOTS && value < cost * (1 + HOLD_IF_UP)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and the one pyramid add.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = MAX_MAIN_POSITIONS - held.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN_SLOTS) continue;
          if (t.created === null || t.earlyPrice <= 0) continue;
          if (rqSol < MIN_RQ_SOL) continue;
          // Recent high and low over the lookback windows.
          let high = 0;
          let low = Infinity;
          let buys = 0;
          for (const tr of t.trades) {
            if (tr.slot > now - LOOKBACK_SLOTS && tr.price > high) high = tr.price;
            if (tr.slot > now - LOW_WINDOW_SLOTS && tr.price < low) low = tr.price;
            if (tr.slot > now - FLOW_WINDOW_SLOTS && tr.buy) buys++;
          }
          if (high <= 0 || low === Infinity) continue;
          if (high < t.earlyPrice * (1 + MIN_PEAK_UP)) continue; // must be a proven runner
          if (price > high * (1 - PULLBACK)) continue; // must have pulled back
          if (price < low * (1 + BOUNCE)) continue; // must be bouncing off the low
          if (flow(t, now, FLOW_WINDOW_SLOTS) < MIN_FLOW_SOL) continue;
          if (buys < MIN_FLOW_BUYS) continue;
          want = FIRST_BUY_SOL;
        } else {
          // One add into strength: the price stepped up from the last add
          // and the position is still up.
          if (h.exiting || !h.filled || h.invested >= STAKE_SOL - 0.005) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * 1.05) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          want = Math.min(ADD_BUY_SOL, STAKE_SOL - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want);
        if (amount > free - tx) amount = free - tx;
        if (amount < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + tx;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing, late only: open a probe when the bot's fills or
      // coins lag the pace AND the run is past PROBE_PACE_MIN of its pace,
      // so the main strategy — which normally clears the bar on its own —
      // is not dragged down by probe fees early on.
      if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
        const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
        const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
        if (pace >= PROBE_PACE_MIN && (needCoins || needFills)) {
          const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= MAX_PROBES) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < PROBE_SOL + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
              max_slippage_bps: BUY_SLIP_BPS,
            });
            probes.set(mint, false);
            free -= PROBE_SOL + tx;
          }
        }
      }
      return orders;
    },
  };
}
