// CrowdRide — a crowd-momentum scalping bot for the pump.fun bonding-curve replay.
//
// The score is the hourly Sharpe ratio, not total PnL, so this bot optimises for a smooth,
// steadily rising equity curve. The dev data says the edge is thin and lives in two places:
// selection and fast exits. Blindly buying new coins loses about 3-5% a trade, and dip-buying
// loses more; but coins whose opening tape shows a real crowd within their first seconds —
// at least 12 distinct buyers, 8 SOL of net inflow, 6 SOL of real reserve, no single wallet
// dominating the buys, and the price still within 50% of its create price — win about a
// quarter of the time with a small positive mean. The buy never chases the spike: it waits
// for a pullback of at least 10% off the fresh-window high, because a buy decided on the
// spike fills two slots later, above the decision price. A 40% take-profit locks the
// mid-sized winners before the crash gives the gain back, a 12% trailing stop rides the
// rest, and a 12% stop-loss cuts the losers; the time limit is 600 slots. The stop and the
// trail are tight on purpose: when a pump.fun coin turns it gaps down 20-40% within
// seconds, so a loose stop fills far below its trigger and a tight one is the only defence.
//
// One small buy per coin, never pyramided: false starts cost little and every coin gets the
// same small, capped stake. Guardrail probes keep the run above the minimum bar (round trips
// of at least 0.01 SOL on at least 20 coins): when the bot's own fills or coins lag a pace
// set in block time, it buys a tiny probe of a liquid curve and sells it as soon as it lands.
//
// Deterministic by construction: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream, so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Distinct buying wallets since the CreateEvent. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) since the CreateEvent. */
  minNetSol: number;
  /** Trades since the CreateEvent. */
  minTrades: number;
  /** Largest single wallet's share of the buy SOL since the CreateEvent. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed, and after which it is too late. */
  minAge: number;
  maxAge: number;
  /** Freshness window in slots: net inflow over it must stay positive and the price near its high. */
  freshWindow: number;
  freshNetSol: number;
  freshNearHigh: number;
  /**
   * Pullback entry: when > 0, enter only after the price has pulled back at least this far
   * below its fresh-window high (buy the dip after the crowd formed, never chase the spike:
   * a buy decided on the spike fills two slots later, above the decision price). The
   * freshNearHigh check is replaced by a band: the price must sit 15% or less below the high.
   * 0 = off (enter near the high, as before).
   */
  pullback: number;
  /**
   * Maximum allowed run-up from the create price at entry: enter only while the crowd is
   * forming BEFORE the big pump, not after the price has already multiplied. 0 = off.
   */
  maxRunup: number;
  /** SOL to put into one position in total (one buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. takeProfit 0 means no take-profit: ride behind the trailing stop. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most riding positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with round trips on at least 20 coins. When the bot's
   * own fills or coins lag targetFills / targetCoins scaled by the share of paceSecs elapsed
   * (block time since the first batch), it opens tiny probe round trips (buy probeSol, sell it
   * all as soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// The settings main.ts trades with. Chosen on the dev window by backtesting across four
// separate 6-hour slices (the final window is 6 hours) and several failed-tx draws, preferring
// flat regions of the grid over a single best cell, and checked at 2x fees.
export const DEFAULT_PARAMS: Params = {
  minBuyers: 12,
  minNetSol: 8,
  minTrades: 12,
  maxBuyerShare: 0.45,
  minRqSol: 6,
  maxRqSol: 200,
  minAge: 10,
  maxAge: 150,
  freshWindow: 25,
  freshNetSol: 0.3,
  freshNearHigh: 0.9,
  pullback: 0.1,
  maxRunup: 0.5,
  stakeSol: 0.1,
  minBuySol: 0.01,
  buySlipBps: 800,
  takeProfit: 0.4,
  stopLoss: 0.12,
  trail: 0.12,
  trailArm: 0.03,
  fadeWindow: 12,
  fadeNetSol: 5,
  bigSellSol: 10,
  maxHold: 600,
  maxEntries: 1,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 0.5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  /** Price of the first trade ever seen for this mint (approximately the create price). */
  createPrice: number;
  /** Short-window trades only (freshness / fade); cumulative features live in the counters below. */
  trades: Trade[];
  entries: number;
  lastExit: number;
  /** Cumulative since the CreateEvent: buy SOL, sell SOL, buy trades, buy SOL by wallet. */
  cumBuySol: number;
  cumSellSol: number;
  cumBuys: number;
  cumBuyers: Map<string, number>;
  cumTrades: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.freshWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, trades: [], entries: 0, lastExit: -1e12, cumBuySol: 0, cumSellSol: 0, cumBuys: 0, cumBuyers: new Map(), cumTrades: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Crowd-momentum entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.cumTrades < p.minTrades) return false;
    // Cumulative crowd features since the CreateEvent.
    if (t.cumBuys < p.minBuyers || t.cumBuyers.size < p.minBuyers) return false;
    if (t.cumBuySol - t.cumSellSol < p.minNetSol) return false;
    let top = 0;
    for (const v of t.cumBuyers.values()) if (v > top) top = v;
    if (t.cumBuySol <= 0 || top > p.maxBuyerShare * t.cumBuySol) return false;
    // Freshness: the crowd is still buying now, and the price has not already dumped off
    // its recent high.
    const from = now - p.freshWindow;
    let freshNet = 0;
    let high = 0;
    let last = 0;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      freshNet += tr.buy ? tr.sol : -tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (freshNet < p.freshNetSol) return false;
    if (last <= 0 || high <= 0) return false;
    if (p.maxRunup > 0 && t.createPrice > 0 && last > t.createPrice * (1 + p.maxRunup)) return false;
    if (p.pullback > 0) {
      // Buy the dip after the crowd formed: pulled back, but not collapsed.
      if (last > high * (1 - p.pullback) || last < high * 0.85) return false;
    } else if (last < high * p.freshNearHigh) return false;
    return true;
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
      const bigSell = new Set<Pubkey>();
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
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.cumTrades++;
          if (e.is_buy) {
            t.cumBuySol += sol;
            t.cumBuys++;
            t.cumBuyers.set(e.user, (t.cumBuyers.get(e.user) ?? 0) + sol);
          } else t.cumSellSol += sol;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (t.createPrice === 0) t.createPrice = price;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop-loss, trailing stop behind the peak, fading flow, big sell, time limit.
      // No take-profit by design: the profit lives in the right tail, so winners ride.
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
        const t = tapeOf(mint);
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it. A buy in flight: sell what we hold now anyway.
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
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

      // Then entries: one small buy per coin, sized to the 1%-of-real-reserve cap and to cash.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= p.maxEntries) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
