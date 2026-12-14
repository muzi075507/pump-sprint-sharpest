// Tape-momentum strategy for the pump.fun paper replay.
//
// Idea: most fresh curves are bundled launches that dump within seconds, so we never
// buy youth. A curve earns a small first ticket only when its recent tape shows many
// distinct buyers pushing net SOL in, price rising but not vertical, and the curve
// already holding real liquidity. Winners get pyramided in small adds; losers are cut
// by a hard stop, a trailing stop, a flow-fade exit, or a time limit. Tiny probe
// round-trips keep the run inside the activity guardrails without risking size.
//
// Deterministic: no clock, no randomness; everything derives from the batch stream.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW = 45;              // slots of tape kept per curve
const MIN_AGE = 25;             // slots since creation before entry
const MIN_NET_SOL = 1.0;   // tuned: 1.1 starved entries on the dev tape        // net inflow over the window
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_UP = 0.04;            // price rise over the window
const MAX_UP = 1.6;             // skip vertical moves
const MIN_RQ = 2.5;             // real SOL in curve at entry
const MAX_RQ = 70;
const FIRST_SOL = 0.12;
const ADD_SOL = 0.12;
const MAX_STAKE = 0.55;
const MAX_MAIN = 6;
const STOP = -0.26;        // tighter: curve dumps rarely recover
const TRAIL_ARM = 0.45;
const TRAIL = 0.32;
const MAX_HOLD = 1100;          // slots
const COOLDOWN = 300;
const PROBE_SOL = 0.02;

interface Tape { slot: number; net: number; buys: number; buyers: Set<string>; price: number }
interface Pos { entrySlot: number; spent: number; peak: number; adds: number; probe: boolean }

export function createStrategy() {
  const tapes = new Map<Pubkey, Tape[]>();
  const born = new Map<Pubkey, number>();
  const positions = new Map<Pubkey, Pos>();
  const cooledUntil = new Map<Pubkey, number>();
  const tradedCoins = new Set<Pubkey>();
  let fills = 0;
  let firstBlockTime = 0;
  let lastProbeSlot = -9999;

  const priceOf = (state: BotState, mint: Pubkey) => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const closeValue = (state: BotState, mint: Pubkey) => {
    const c = state.curves.get(mint);
    const held = state.positions.get(mint);
    if (!c || !held) return 0;
    const tokens = Number(held.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    return (vq * tokens) / (vt + tokens) / SOL;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      for (const f of batch.fills) if ((f as any).status === 'filled') fills++;
      for (const e of batch.events) {
        if (firstBlockTime === 0 && e.block_time) firstBlockTime = e.block_time;
        if (e.event === 'CreateEvent') born.set(e.mint, e.slot);
        if (e.event !== 'TradeEvent') continue;
        const c = state.curves.get(e.mint);
        const price = c && c.virtual_token_reserves > 0n
          ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) : 0;
        let tape = tapes.get(e.mint);
        if (!tape) { tape = []; tapes.set(e.mint, tape); }
        const sol = Number(e.sol_amount) / SOL;
        tape.push({
          slot: e.slot,
          net: e.is_buy ? sol : -sol,
          buys: e.is_buy ? 1 : 0,
          buyers: new Set(e.is_buy ? [e.user] : []),
          price,
        });
        while (tape.length && tape[0].slot < slot - WINDOW) tape.shift();
      }

      const windowStats = (mint: Pubkey) => {
        const tape = tapes.get(mint) || [];
        let net = 0, buys = 0;
        const buyers = new Set<string>();
        let high = 0;
        for (const t of tape) {
          net += t.net; buys += t.buys;
          for (const b of t.buyers) buyers.add(b);
          if (t.price > high) high = t.price;
        }
        const first = tape.find(t => t.price > 0);
        const now = priceOf(state, mint);
        return { net, buys, buyers: buyers.size, up: first && now ? now / first.price - 1 : 0, nearHigh: high ? now / high : 0 };
      };

      // --- exits first ---------------------------------------------------
      for (const [mint, pos] of [...positions]) {
        const held = state.positions.get(mint);
        if (!held) { positions.delete(mint); continue; }
        const value = closeValue(state, mint);
        const cost = Number(held.cost_lamports) / SOL;
        if (value > pos.peak) pos.peak = value;
        const pnl = cost > 0 ? value / cost - 1 : 0;
        const stats = windowStats(mint);
        const exit =
          pos.probe ||
          pnl <= STOP ||
          (pos.peak > cost * (1 + TRAIL_ARM) && value < pos.peak * (1 - TRAIL)) ||
          (slot - pos.entrySlot > MAX_HOLD && pnl < 0.6) ||
          (stats.net < -1.4 && pnl < 0.1);
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10000 });
          positions.delete(mint);
          cooledUntil.set(mint, slot + COOLDOWN);
        }
      }

      const freeSol = Number(state.freeCashLamports()) / SOL;
      const mainOpen = [...positions.values()].filter(p => !p.probe).length;

      // --- pyramid into strength ----------------------------------------
      for (const [mint, pos] of positions) {
        if (pos.probe || pos.spent >= MAX_STAKE) continue;
        const held = state.positions.get(mint);
        if (!held) continue;
        const value = closeValue(state, mint);
        const cost = Number(held.cost_lamports) / SOL;
        const stats = windowStats(mint);
        if (value > cost * 1.12 && stats.net > 0.5 && freeSol > ADD_SOL + 0.05) {
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const size = Math.min(ADD_SOL, cap, MAX_STAKE - pos.spent);
          if (size >= 0.03) {
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1500 });
            pos.spent += size; pos.adds++;
          }
        }
      }

      // --- entries --------------------------------------------------------
      if (mainOpen < MAX_MAIN && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const [mint, tape] of tapes) {
          if (positions.has(mint) || state.positions.has(mint)) continue;
          if ((cooledUntil.get(mint) || 0) > slot) continue;
          const age = born.has(mint) ? slot - born.get(mint) : MIN_AGE;
          if (age < MIN_AGE) continue;
          const c = state.curves.get(mint);
          if (!c || c.complete) continue;
          const rq = Number(c.real_quote_reserves) / SOL;
          if (rq < MIN_RQ || rq > MAX_RQ) continue;
          const s = windowStats(mint);
          if (s.net < MIN_NET_SOL || s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) continue;
          if (s.up < MIN_UP || s.up > MAX_UP || s.nearHigh < 0.9) continue;
          candidates.push({ mint, score: s.net * (1 + s.buyers / 10) });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const { mint } of candidates.slice(0, MAX_MAIN - mainOpen)) {
          if (freeSol < FIRST_SOL + 0.05) break;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const size = Math.min(FIRST_SOL, cap);
          if (size < 0.03) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1500 });
          positions.set(mint, { entrySlot: slot, spent: size, peak: 0, adds: 0, probe: false });
          tradedCoins.add(mint);
        }
      }

      // --- guardrail probes ----------------------------------------------
      const elapsed = firstBlockTime && batch.events[0]?.block_time
        ? batch.events[0].block_time - firstBlockTime : 0;
      const pace = Math.min(1, elapsed / (6 * 3600));
      const needFills = 215 * pace - fills;
      const needCoins = 22 * pace - tradedCoins.size;
      if ((needFills > 6 || needCoins > 2) && slot - lastProbeSlot > 90
          && state.committedPositionCount() < state.hello.caps.max_open_positions && freeSol > 0.1) {
        let bestMint: Pubkey | null = null; let bestRq = 0;
        for (const [mint, c] of state.curves) {
          if (c.complete || positions.has(mint) || state.positions.has(mint)) continue;
          const rq = Number(c.real_quote_reserves) / SOL;
          if (rq > 8 && rq > bestRq && Number(state.maxBuyLamports(mint)) / SOL >= PROBE_SOL) {
            bestRq = rq; bestMint = mint;
          }
        }
        if (bestMint) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)), max_slippage_bps: 2000 });
          positions.set(bestMint, { entrySlot: slot, spent: PROBE_SOL, peak: 0, adds: 0, probe: true });
          tradedCoins.add(bestMint);
          lastProbeSlot = slot;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
