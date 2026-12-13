const M = 60000, AHEAD = 5, RATE = 0.03, N = 8;
const RUN = AHEAD * 60000;               // fixed window to measure a trade's run: 5 minutes
const API = "https://api.hyperliquid.xyz/info";
const SCAN_MAIN = 25, SCAN_XYZ = 15;     // markets the scout watches, by volume
let timer = null, S = null, run = 0, CH = [], COIN = "BTC";
let MARKETS = null, scanTimer = null, scanning = false;
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

// Market facts the model looks at, using only candles up to index i
function features(c, i) {
  if (i < 30) return null;
  const p = c.slice(i - 30, i + 1), px = p.map(k => +k.c), v = p.map(k => +k.v);
  const r = px.slice(1).map((x, j) => x / px[j] - 1);
  const vol = Math.sqrt(mean(r.map(x => x * x))) || 1e-6, last = px[30];
  const clip = x => Math.max(-3, Math.min(3, x));
  const ret = n => clip((last / px[30 - n] - 1) / (vol * Math.sqrt(n)));
  const d = r.slice(-14), up = d.filter(x => x > 0).reduce((a, b) => a + b, 0);
  const all = d.reduce((a, b) => a + Math.abs(b), 0) || 1e-9;
  return [1, ret(1), ret(5), ret(15),
    clip((last / mean(px.slice(-20)) - 1) / (vol * 4)),
    up / all * 2 - 1,
    clip(v[30] / (mean(v) || 1) - 1),
    clip((+p[30].h - +p[30].l) / last / vol - 1)];
}
const predict = (w, x) => 1 / (1 + Math.exp(-w.reduce((s, wi, j) => s + wi * x[j], 0)));
function learn(w, x, up) {           // nudge weights toward what really happened
  const err = up - predict(w, x);
  for (let j = 0; j < w.length; j++) w[j] += RATE * (err * x[j] - 0.01 * w[j]);
}
// All settings are in percent, except the goal and the leverage.
// goal = the net dollars you want above the stake ($0.50 to $2.50).
// The stake is a constant here: $5. Leverage is not a setting: the model picks it.
const STAKE = 5;
const GOALS = [0.5, 1, 1.5, 2, 2.5];        // net dollars above the stake
// The default goal is Auto: the model uses the biggest goal that works now, so the board
// does not sit idle behind a goal that the stop-loss limit makes unreachable.
const GOAL_AUTO = 0;
const LEV_MIN = 1;                           // the lowest leverage the plan may pick
const CFG = { thr: 60, sl: 0.8, slAuto: true, goal: GOAL_AUTO };
// The default stop loss follows the target: 1.5 times the target price move. So one
// loss costs 1.5 wins, not 16, which is what a fixed 0.80% stop does against a 0.05%
// target. The stop box keeps your own value once you change it.
const SL_RATIO = 1.5;
// The auto target sits a little under the normal move of the picked window, so the hunt
// rule passes with a margin instead of on an exact-equal check.
const AUTO_MARGIN = 0.8;
// The auto target never goes under the round-trip cost: it stays 10% above it, so a win
// can pay.
const AUTO_COST_HEADROOM = 1.1;
const WINDOWS = [5, 10, 20];       // minutes a trade may take to reach its target
// The goal: the net dollars you want above the stake. GOAL_AUTO means the board picks
// the biggest goal that works now.
const goalOf = state => GOALS.includes(+state.cfg.goal) ? +state.cfg.goal : GOAL_AUTO;
// The window the model picks: the one that needs the least leverage for the goal.
const winMin = state => plan(state).w;
const suggestSl = pct => Math.min(100, Math.max(0.02, Math.round(SL_RATIO * pct * 1000) / 1000));
const p3 = x => String(+Number(x).toFixed(3));      // 0.075, 0.8, 12.5
const fresh = () => ({ w: Array(N).fill(0), log: [], pending: [], last: 0,
  pos: null, trades: [], auto: false, cfg: { ...CFG }, blockUntil: 0 });
function load(raw) {                 // older saved states have no pos, trades or auto
  const s = raw || fresh();
  s.log = s.log || []; s.pending = s.pending || [];
  s.pos = s.pos || null; s.trades = s.trades || [];
  // A trade with no window can never get a run measured, so it must not count.
  s.trades = s.trades.filter(t => t.runUntil);
  s.auto = !!s.auto; s.blockUntil = s.blockUntil || 0;
  const c = s.cfg || {};
  if (c.tp !== undefined || c.baseTp !== undefined || c.tpScale !== undefined || c.tpAuto !== undefined) {
    // old shape: fractions, and three take-profit fields. Convert to the one rule.
    s.cfg = { thr: (c.thr === undefined ? CFG.thr : c.thr * 100),
      base: c.baseTp !== undefined ? c.baseTp : c.tp * 100,
      add: c.tpScale || 0,
      sl: c.sl === undefined ? CFG.sl : c.sl * 100 };
  } else s.cfg = { ...CFG, ...c };
  delete s.cfg.learn;              // the learned take profit is gone
  delete s.cfg.base; delete s.cfg.add; delete s.cfg.stake;   // the fixed percent and the stake box are gone
  // The multiple box, the leverage box and the window picker are gone. The goal and
  // the model's own window and leverage replace them.
  delete s.cfg.mult; delete s.cfg.targetAuto; delete s.cfg.lev; delete s.cfg.window;
  s.cfg.goal = goalOf(s);          // a missing or broken goal falls back to auto
  // States saved before this rule have no flag: their stop follows the target too.
  s.cfg.slAuto = s.cfg.slAuto !== undefined ? !!s.cfg.slAuto : true;
  return s;
}

function update(state, candles) {
  const at = new Map(candles.map((k, i) => [k.t, i]));
  // 1. self-check predictions whose 5 minutes are over
  state.pending = state.pending.filter(q => {
    const i = at.get(q.t + AHEAD * M);
    if (i === undefined) return candles.length && candles[candles.length - 1].t < q.t + AHEAD * M;
    const out = +candles[i].c, up = out > q.price ? 1 : 0;
    learn(state.w, q.x, up);
    if (out !== q.price) state.log.unshift({ ...q, x: undefined, up,
      right: q.call ? (q.call === "UP") === !!up : null });
    state.log.length = Math.min(state.log.length, 300);
    return false;
  });
  // 2. make one new prediction per finished candle
  const i = candles.length - 1, k = candles[i];
  if (!k || k.t <= state.last) return;
  const x = features(candles, i);
  if (!x) return;
  const p = predict(state.w, x);
  state.pending.push({ t: k.t, price: +k.c, x, p, call: p > 0.55 ? "UP" : p < 0.45 ? "DOWN" : null });
  state.last = k.t;
}

function pretrain(state, c) {
  for (let pass = 0; pass < 3; pass++)
    for (let i = 30; i + AHEAD < c.length; i++)
      if (+c[i + AHEAD].c !== +c[i].c) learn(state.w, features(c, i), +c[i + AHEAD].c > +c[i].c ? 1 : 0);
}

// Every market that can be tracked: coins on the main market, and stock or
// commodity perps on the xyz market. Sorted later by traded volume.
async function markets() {
  if (MARKETS) return MARKETS;
  const out = { main: [], xyz: [] };
  for (const dex of [null, "xyz"]) {
    const body = { type: "metaAndAssetCtxs" };
    if (dex) body.dex = dex;
    const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    if (!res.ok) throw new Error("market list HTTP " + res.status);
    const [meta, ctxs] = await res.json();
    meta.universe.forEach((a, i) => {
      (dex ? out.xyz : out.main).push({ name: a.name, vol: +(ctxs[i] && ctxs[i].dayNtlVlm) || 0 });
    });
  }
  MARKETS = out;
  return out;
}
const byVolume = (list, n) => list.slice().sort((a, b) => b.vol - a.vol).slice(0, n);

// One scouted market, from its candles only. Pure, so it can be tested.
function scanRow(name, k) {
  if (!k || k.length < 31) return null;
  const i = k.length - 1, x = features(k, i);
  if (!x) return null;
  const px = k.map(c => +c.c), r = [];
  for (let j = 5; j < px.length; j++) r.push(Math.abs(px[j] / px[j - 5] - 1) * 100);
  const move = r.length ? mean(r) : 0;                       // typical 5-min move, percent
  const score = Math.max(-1, Math.min(1, (x[1] + x[2] + x[3]) / 3));   // 1, 5, 15-min push
  return { name, score, move, r5: (px[i] / px[i - 5] - 1) * 100,
    call: score > 0.35 ? "BULL" : score < -0.35 ? "BEAR" : "quiet",
    worth: Math.abs(score) * move };                          // percent, if the call is right
}

async function candles(coin, minutes) {
  const now = Date.now();
  const res = await fetch(API, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot",
      req: { coin, interval: "1m", startTime: now - minutes * M, endTime: now } }) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return (await res.json()).filter(k => k.T < now);   // finished candles only
}

const lastPx = () => CH.length ? +CH[CH.length - 1].c : null;
const latestCall = () => S && S.pending.length ? S.pending[S.pending.length - 1] : null;

// How far the price really ran in your favour, in a FIXED window after entry.
// It ignores when the trade closed, so a take profit cannot cut its own measurement.
// Candles are the data: the best high (LONG) or best low (SHORT) inside the window.
function windowRun(k, entryT, side, px, until) {
  const w = (k || []).filter(b => b.t >= entryT && b.t <= until);
  if (!w.length || !px) return null;
  const best = side === "LONG" ? Math.max(...w.map(b => +b.h)) : Math.min(...w.map(b => +b.l));
  return (best / px - 1) * 100 * (side === "LONG" ? 1 : -1);
}

// Fill in the run for every closed trade whose window is over. Returns how many.
function measureRuns(state) {
  let done = 0;
  for (const t of state.trades || []) {
    if (t.runPct !== null && t.runPct !== undefined) continue;
    if (!t.runUntil || Date.now() < t.runUntil) continue;
    const r = windowRun(CH, t.openT, t.side, t.openPx, t.runUntil);
    if (r !== null) { t.runPct = r; done++; }
  }
  return done;
}

// How far this market moves in your favour in the typical case: the median of the best
// excursion of every window of `minutes` minutes in recent candles, in percent. The
// board uses it to skip trades whose target is bigger than the market can give.
function typicalRun(k, minutes = 5) {
  const n = Math.max(1, Math.round(minutes));
  if (!k || k.length < 31) return null;
  const w = k.slice(-Math.max(60, n * 4)), runs = [];
  for (let i = 0; i + n < w.length; i++) {
    let up = -Infinity, dn = Infinity;
    for (let j = i; j <= i + n; j++) {
      up = Math.max(up, +w[j].h); dn = Math.min(dn, +w[j].l);
    }
    const c = +w[i].c;
    runs.push(Math.max(up / c - 1, 1 - dn / c) * 100);
  }
  runs.sort((a, b) => a - b);
  return runs.length ? runs[Math.floor(runs.length / 2)] : null;
}
const normalMove = state => typicalRun(CH, winMin(state));   // for the picked window

// A stop that costs more than the stake is not a risk you can take, so the plan caps the
// leverage. The stop is SL_RATIO times the target, so:
//   stake x lev x stop / 100 <= stake  ->  lev <= (stake / SL_RATIO - goal) x 100 / (stake x cost)
// With the $5.00 stake and the 0.13% cost that is about 435X for the $0.50 goal and
// 128X for the $2.50 goal. A bigger leverage would put the stop loss above the stake.
function levCap(goal) {
  const room = STAKE / SL_RATIO - (goal || 0);
  const cap = room <= 0 ? LEV_MIN
    : Math.max(LEV_MIN, Math.floor(room * 100 / (STAKE * COST.taker)));
  // The stop is rounded to 3 decimals, so check the rounded stop and step down if the
  // rounded value costs more than the stake.
  const risk = lev => {
    const stop = Math.round(SL_RATIO * (goal * 100 / (STAKE * lev) + COST.taker) * 1000) / 1000;
    return STAKE * lev * stop / 100;
  };
  let out = cap;
  while (out > LEV_MIN && risk(out) > STAKE) out--;
  return out;
}

// ONE rule for a goal in one window: the target, its net, the leverage it needs, and
// whether it fits under the stop-loss limit. plan() and the auto goal both use it, so
// the fit rule is written once.
function goalRow(goal, w, k = CH) {
  const cap = levCap(goal), floor = COST.taker * AUTO_COST_HEADROOM;
  const reach = typicalRun(k, w);
  const pct = reach === null ? null : Math.max(reach * AUTO_MARGIN, floor);
  const net = pct === null ? null : pct - COST.taker;
  const lev = net && net > 0 ? Math.ceil(goal * 100 / (STAKE * net)) : null;
  return { w, reach, pct, net, lev, ok: lev !== null && lev >= LEV_MIN && lev <= cap };
}
// The goal the plan uses: yours, or for auto the biggest goal that works now. A concrete
// goal does not come back here, so plan() can answer "does this goal fit?" by itself.
function planGoal(state, k = CH) {
  const want = goalOf(state);
  if (want) return want;
  const ok = GOALS.slice().sort((a, b) => b - a).find(g => plan(state, g, k).fit);
  return ok !== undefined ? ok : GOALS[0];
}

// What a market pays for one goal now, or null. Pure, so the goal scout can ask about
// any market without touching the board.
function goalFit(name, k, goal) {
  const fit = WINDOWS.map(w => goalRow(goal, w, k)).filter(r => r.ok)
    .sort((a, b) => a.lev - b.lev || a.w - b.w)[0];
  if (!fit) return null;
  const pct = goal * 100 / (STAKE * fit.lev) + COST.taker;
  return { name, goal, w: fit.w, lev: fit.lev, pct, net: pct - COST.taker };
}
// The best goal a market pays now: your pinned goal, or the biggest that works.
function marketGoal(name, k, want) {
  if (want) return goalFit(name, k, want);
  return GOALS.slice().sort((a, b) => b - a)
    .map(g => goalFit(name, k, g)).filter(Boolean)[0] || null;
}
// The model's call on another market, with the weights the board learned. The same rule
// as update(): UP above 55%, DOWN below 45%, else no call.
function callOf(state, k) {
  if (!state || !k || k.length < 31) return null;
  const x = features(k, k.length - 1);
  if (!x) return null;
  const p = predict(state.w, x);
  return { call: p > 0.55 ? "UP" : p < 0.45 ? "DOWN" : null,
    score: Math.round(100 * Math.max(p, 1 - p)) };
}
// The same words as the scout table. "quiet" means no call, so the board would refuse it.
const callWord = call => call === "UP" ? "bull" : call === "DOWN" ? "bear" : "quiet";

// THE PLAN: your dollar goal, the window that pays it, and the leverage that does it.
// The target is 0.8 of the picked window's normal move, but never under the cost. The
// leverage is then the smallest one that turns that net move into your goal, rounded
// up, and it never goes above levCap. The model picks the window that needs the least
// leverage, so it picks the window with the biggest normal move. If no window pays the
// goal inside that cap, the plan says so and the board does not open a trade.
function plan(state, goalPick, k = CH) {
  const goal = goalPick !== undefined ? goalPick : planGoal(state, k);
  const cap = levCap(goal), rows = WINDOWS.map(w => goalRow(goal, w, k));
  const fit = rows.filter(r => r.ok).sort((a, b) => a.lev - b.lev || a.w - b.w)[0];
  if (fit) return { goal, w: fit.w, reach: fit.reach, lev: fit.lev, fit: true, rows, cap,
    pct: goal * 100 / (STAKE * fit.lev) + COST.taker };
  const best = rows.filter(r => r.reach !== null).sort((a, b) => b.net - a.net)[0];
  return { goal, w: best ? best.w : WINDOWS[0], reach: best ? best.reach : null,
    lev: cap, fit: false, rows, cap,
    pct: best && best.pct !== null ? best.pct : COST.taker * AUTO_COST_HEADROOM,
    need: best && best.net > 0 ? Math.ceil(goal * 100 / (STAKE * best.net)) : null };
}

// What the goal needs, and whether this market can give it now.
function goalLine(state) {
  const p = plan(state), auto = goalOf(state) === GOAL_AUTO;
  const head = auto
    ? `Goal auto: the biggest goal that works now is $${p.goal.toFixed(2)}`
    : `Goal $${p.goal.toFixed(2)} net above your $${STAKE.toFixed(2)} stake`;
  if (p.reach === null) return (auto ? "Goal auto: waiting for candles."
    : head + ". Waiting for candles.");
  // Auto picked the smallest goal and even that does not fit: say so, and do not call it
  // the biggest goal that works.
  if (auto && !p.fit) {
    if (!(p.rows.some(r => r.net > 0)))
      return `Goal auto: no goal works now. No window gives more than the ` +
        `${COST.taker.toFixed(2)}% cost, so any trade loses money.`;
    return `Goal auto: no goal works now. The best window (${p.w} min) moves ` +
      `${p.reach.toFixed(2)}%, so even $${p.goal.toFixed(2)} would need ` +
      `${p.need === null ? "more" : p.need + "X"}, above the ${p.cap}X stop-loss ` +
      "limit. The board waits for a bigger move.";
  }
  if (p.fit) return head + `: reachable now. The model picks a ${p.w}-minute window at ` +
    `${p.lev}X, so a ${p.pct.toFixed(2)}% move pays it: ` +
    `${money(dollars(p.pct - COST.taker, p.lev))} net on a $${STAKE.toFixed(2)} stake.`;
  const best = p.rows.filter(r => r.reach !== null).sort((a, b) => b.net - a.net)[0];
  if (!(best.net > 0)) return head + `. No window gives more than the ` +
    `${COST.taker.toFixed(2)}% cost now, so any trade loses money.`;
  const would = Math.ceil(p.goal * 100 / (STAKE * best.net));
  // Say which goal does work now, so you can press that button instead.
  const can = GOALS.filter(g => g < p.goal && plan(state, g).fit).sort((a, b) => b - a)[0];
  return head + `: not reachable now. The best window (${best.w} min) moves ` +
    `${best.reach.toFixed(2)}%, so the most you can make inside the ${p.cap}X stop-loss ` +
    `limit is ${money(dollars(best.net, p.cap))}, and $${p.goal.toFixed(2)} would need ` +
    `about ${would}X.` +
    (can ? ` The biggest goal that works now is $${can.toFixed(2)}.` : "");
}

// Which window the model picks, and why.
function windowPick(state) {
  const p = plan(state);
  const list = p.rows.map(r => `${r.w} min ${r.reach === null ? "?" : r.reach.toFixed(2) + "%"}`).join(", ");
  return `Normal move by window: ${list}. ` + (p.fit
    ? `The model picks ${p.w} minutes, the window that pays the goal with the least ` +
      `leverage: ${p.lev}X. The stop-loss limit is ${p.cap}X.`
    : `No window pays ${goalOf(state) === GOAL_AUTO ? "any goal" : `a $${p.goal.toFixed(2)} goal`} ` +
      `with the stop under your $5.00 stake (limit ${p.cap}X) now, so the board waits.`);
}

// ONE RULE for take profit: the move that turns the normal move of the picked window
// into your dollar goal. No take profit learns: a learned level lost to the best fixed
// level on every market we tested (BTC, ETH, TSLA, 48 h).
function takeProfit(state) {
  const p = plan(state);
  return { pct: p.pct, lev: p.lev, win: p.w, goal: p.goal, reach: p.reach, fit: p.fit, cap: p.cap };
}

// The stop you actually use: the target's suggestion while the follower is on, else
// your own value. It is worked out from the target each time, so it cannot go stale.
function stopLoss(state) {
  const c = state.cfg, tp = takeProfit(state);
  const auto = c.slAuto !== false;
  return { pct: auto ? suggestSl(tp.pct) : Math.max(0.02, +c.sl || suggestSl(tp.pct)), auto };
}

// Buy/Sell fill at the price now, not at the old call price. This is a paper fill:
// you type nothing and no order goes out. If you are late, the fill price shows it.
function closePos(state, px, why) {
  const pos = state.pos;
  if (!pos) return "No position to close.";
  const pnlPct = (px / pos.px - 1) * 100 * (pos.side === "LONG" ? 1 : -1);
  const runUntil = pos.runUntil || pos.t + winMin(state) * M;
  state.trades.unshift({ side: pos.side, openPx: pos.px, openT: pos.t, lev: pos.lev || 10,
    closePx: px, closeT: Date.now(), pnlPct, lateSec: pos.lateSec,
    signal: pos.signal, why, runUntil,
    runPct: Date.now() >= runUntil ? windowRun(CH, pos.t, pos.side, pos.px, runUntil) : null });
  state.trades.length = Math.min(state.trades.length, 100);
  state.pos = null;
  state.blockUntil = Date.now() + AHEAD * M;   // no instant re-entry on the same call
  return `Closed ${pos.side} at ${px}: ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%`;
}

function openPos(state, px, side, why) {
  const q = latestCall(), t = Date.now();
  const sig = q ? { t: q.t, px: q.price, call: q.call } : null;
  const lateSec = sig ? Math.round((t - (sig.t + M)) / 1000) : null;
  // Freeze the plan for this trade: the target, the stop and the leverage stay as they
  // were at the fill. A moving target would close the trade early or late.
  const tp = takeProfit(state), sl = stopLoss(state);
  state.pos = { side: side === "BUY" ? "LONG" : "SHORT", px, t, signal: sig, lateSec, why,
    lev: tp.lev, tp: tp.pct, sl: sl.pct,
    runUntil: t + tp.win * M, sigMovePct: sig ? (px / sig.px - 1) * 100 : null };
  const late = lateSec === null ? "" : lateSec >= 0
    ? `, filled ${lateSec}s after the call` : `, filled ${-lateSec}s before the call`;
  return `Opened ${state.pos.side} at ${px}${late}`;
}

// Buy/Sell from the buttons: record your own fill, or close your open position.
function trade(state, side) {
  const px = lastPx();
  if (!px) return "Wait for the first price.";
  if (state.pos) {
    if ((state.pos.side === "LONG") === (side === "BUY")) return `You are already ${state.pos.side}.`;
    return closePos(state, px, "you closed it");
  }
  return openPos(state, px, side, "you opened it");
}

// Auto paper: the board opens and closes positions by itself. No order is sent.
// It checks the live price each tick, so it also acts 20 s after a strong call.
function auto(state, pxIn, qIn) {
  if (!state || !state.auto) return null;
  const px = pxIn || lastPx();
  if (!px) return null;
  const q = qIn !== undefined ? qIn : latestCall(), c = state.cfg;
  const score = q ? Math.max(q.p, 1 - q.p) * 100 : 0;      // model score, percent
  const recent = q && Date.now() - (q.t + M) < 3 * M;
  const p = state.pos;
  if (p) {
    const move = (px / p.px - 1) * 100 * (p.side === "LONG" ? 1 : -1);   // percent
    // Use the plan the trade opened with. Older positions have none, so fall back.
    const tgt = p.tp !== undefined ? p.tp : takeProfit(state).pct;
    const stp = p.sl !== undefined ? p.sl : stopLoss(state).pct;
    if (move >= tgt) return closePos(state, px, `auto take-profit ${move.toFixed(2)}%`);
    if (move <= -stp) return closePos(state, px, `auto stop-loss ${move.toFixed(2)}%`);
    if (recent && q.call && score >= c.thr && (q.call === "UP") !== (p.side === "LONG"))
      return closePos(state, px, `auto close: ${q.call} call at ${Math.round(score)}%`);
    return null;
  }
  if (Date.now() < state.blockUntil) return null;
  if (!recent || !q.call || score < c.thr) return null;
  // Only open when the market can give the goal: hunt for the trade, not any trade.
  const tp = takeProfit(state);
  if (!tp.fit)
    return `No trade: a $${tp.goal.toFixed(2)} goal needs more than this market gives now ` +
      `(the ${tp.win}-minute window moves ${tp.reach === null ? "?" : tp.reach.toFixed(2) + "%"}, ` +
      `with the stop under your $${STAKE.toFixed(2)} stake, limit ${tp.cap}X). ` +
      `The board waits for a bigger move or a smaller goal.`;
  return openPos(state, px, q.call === "UP" ? "BUY" : "SELL",
    `auto ${q.call} call at ${Math.round(score)}%`);   // score is already percent
}

// The cost cases live here and only here. backtest_costs.js imports them, so the board
// and the backtest cannot drift apart. Each side pays a fee and a slippage; the round
// trip is both sides. A paper fill keeps the raw price move, and shows these nets.
// A limit (maker) order pays no slippage, because you set the price.
const CASES = [
  { key: "maker", label: "Hyperliquid maker", fee: 0.015, slip: 0 },
  { key: "taker", label: "Hyperliquid taker", fee: 0.045, slip: 0.02 },
  { key: "project", label: "project assumption", fee: 0.30, slip: 0.10 },
];
const sides = c => `fee ${c.fee.toFixed(3)}%` +
  (c.slip ? ` + slippage ${c.slip.toFixed(2)}%` : "") + " per side";
const nameOf = c => `${c.label} (${sides(c)})`;
const roundTrip = c => 2 * (c.fee + c.slip);            // both sides, percent of the position
const COST = Object.fromEntries(CASES.map(c => [c.key, roundTrip(c)]));   // 0.03, 0.13, 0.80
// The help text under Your fills is built from the same cases, never typed by hand.
function costHelp() {
  if (typeof document === "undefined") return;
  const el = document.getElementById("costhelp");
  if (!el) return;
  el.textContent = "Raw is the price move. Net is that move minus the round-trip cost, " +
    `in ${CASES.length} cases: ` +
    CASES.map(c => `${roundTrip(c).toFixed(2)}% (${sides(c)})`).join(", ") +
    ". The dollars after each net use the $5 stake and the leverage of that trade.";
}
const sgn = x => `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`;
// Dollars: the $5 stake times the leverage is the position, so a move of pct
// percent is worth stake x leverage x pct / 100 dollars.
const dollars = (pct, lev) => STAKE * (lev || 10) * pct / 100;
const money = n => `${n >= 0 ? "+$" : "-$"}${Math.abs(n).toFixed(2)}`;
// The net of a move in every cost case, cheapest case first. Built from CASES, so a new
// case shows up here without another edit.
const netAll = (x, lev) => "net " + CASES.map(c => {
  const rt = roundTrip(c);
  return `${sgn(x - rt)} (${money(dollars(x - rt, lev))}) at ${rt.toFixed(2)}%`;
}).join(", ");

const better = (pos, movePct) => movePct === null ? "" :      // is your fill better than the call price?
  (pos.side === "LONG" ? -movePct : movePct) >= 0 ? "better" : "worse";

function draw() {
  const cv = typeof document !== "undefined" && document.getElementById("chart");
  if (!cv || CH.length < 2) return;
  const k = CH.slice(-120), dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 680, H = 180;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const lo = Math.min(...k.map(x => +x.l)), hi = Math.max(...k.map(x => +x.h));
  const pad = (hi - lo) * 0.1 || hi * 1e-4 + 0.5, span = hi - lo + 2 * pad;
  const L = 8, R = W - 66, y = p => H - 10 - ((p - lo + pad) / span) * (H - 20);
  const x = i => L + (k.length > 1 ? i / (k.length - 1) : 0) * (R - L);
  // candle bodies as thin sticks
  k.forEach((b, i) => {
    const up = +b.c >= +b.o;
    g.strokeStyle = up ? "#2f8f5b" : "#a33b4b";
    g.beginPath(); g.moveTo(x(i), y(+b.h)); g.lineTo(x(i), y(+b.l)); g.stroke();
  });
  // close line
  g.strokeStyle = "#7d9bff"; g.lineWidth = 1.2; g.beginPath();
  k.forEach((b, i) => i ? g.lineTo(x(i), y(+b.c)) : g.moveTo(x(i), y(+b.c)));
  g.stroke();
  // your open position
  if (S && S.pos) {
    g.strokeStyle = S.pos.side === "LONG" ? "#59d18d" : "#ff7a8a";
    g.setLineDash([4, 3]); g.beginPath();
    g.moveTo(L, y(S.pos.px)); g.lineTo(R, y(S.pos.px)); g.stroke(); g.setLineDash([]);
  }
  // call and fill markers
  const idxAt = t => { let best = 0, d = Infinity;
    k.forEach((b, i) => { const dd = Math.abs(b.t - t); if (dd < d) { d = dd; best = i; } });
    return d < 3 * M ? best : -1; };
  const dot = (t, px, color) => { const i = idxAt(t); if (i < 0) return;
    g.fillStyle = color; g.beginPath(); g.arc(x(i), y(px), 3.5, 0, 7); g.fill(); };
  (S ? S.pending.slice(-10) : []).forEach(q => dot(q.t + AHEAD * M, q.price, "#c9a227"));
  (S ? S.trades.slice(0, 10) : []).forEach(e => {
    dot(e.openT, e.openPx, e.side === "LONG" ? "#59d18d" : "#ff7a8a");
    dot(e.closeT, e.closePx, "#8fa4d6");
  });
  // last price label
  const lp = +k[k.length - 1].c;
  g.fillStyle = "#e6e8ee"; g.font = "12px system-ui";
  g.fillText(String(lp), R + 6, y(lp) + 4);
}

function show(coin) {
  const $ = id => document.getElementById(id);
  const q = latestCall(), px = lastPx();
  if (q) $("now").textContent = `${coin} ${q.price}: next ${AHEAD} min → ` +
    (q.call ? `${q.call} (model score ${Math.round(100 * Math.max(q.p, 1 - q.p))}%)` : "NO CALL (unsure)");
  const c = S.log.filter(e => e.right !== null);
  if (c.length) {
    const hit = 100 * c.filter(e => e.right).length / c.length;
    const ups = mean(c.map(e => e.up));
    $("stats").textContent = `Model right ${hit.toFixed(1)}% of ${c.length} calls. ` +
      `Always guessing one direction: ${(100 * Math.max(ups, 1 - ups)).toFixed(1)}%.`;
  } else $("stats").textContent = "No calls checked yet.";
  // position line: what you hold, and how far your fill is from the call price
  const p = S.pos;
  $("pos").textContent = !p ? "No position." : (() => {
    const live = px ? (px / p.px - 1) * 100 * (p.side === "LONG" ? 1 : -1) : 0;
    const when = new Date(p.t).toLocaleTimeString();
    const late = p.lateSec === null ? "filled before any call, at the live price"
      : `Filled ${Math.abs(p.lateSec)}s ${p.lateSec >= 0 ? "after" : "before"} the call`;
    const why = p.why ? ` [${p.why}]` : "";
    return `${p.side} from ${p.px} at ${when} (${sgn(live)} raw, ${netAll(live, p.lev)})${why}. ` +
      `${late}; your price is ${Math.abs(p.sigMovePct || 0).toFixed(2)}% ` +
      `${p.signal && p.lateSec !== null ? better(p, p.sigMovePct) : ""} than the call price.`;
  })();
  const tp = takeProfit(S);
  // The goal buttons show which goal is on, including the auto chip.
  document.querySelectorAll(".goalbtn").forEach(b => {
    b.className = "goalbtn" + (+b.dataset.g === goalOf(S) ? " on" : "");
  });
  // Same rule for the stop: the stored value and the box follow the target.
  const stop = stopLoss(S), sb = $("sl");
  if (stop.auto && sb && document.activeElement !== sb) {
    S.cfg.sl = stop.pct;
    if (sb.value !== p3(stop.pct)) sb.value = p3(stop.pct);
  }
  const wm = tp.win, risk = dollars(stop.pct, tp.lev);
  $("tpshow").textContent = tp.fit
    ? `Goal $${tp.goal.toFixed(2)} net above your $${STAKE.toFixed(2)} stake: the model picks ` +
      `${wm} minutes at ${tp.lev}X, so the target is a ${tp.pct.toFixed(2)}% price move ` +
      `($${dollars(tp.pct, tp.lev).toFixed(2)} before costs). ` +
      `Stop loss ${p3(stop.pct)}% ` +
      (stop.auto ? `(${SL_RATIO} times the target, the default)` : "(set by you)") +
      ` risks ${money(-risk)} at ${tp.lev}X.` +
      (risk > STAKE ? ` That is more than your $${STAKE.toFixed(2)} stake, so a real exchange ` +
        "would close the trade before the stop." : "")
    : `Goal $${tp.goal.toFixed(2)} net: not reachable now. It needs about ` +
      `${plan(S).need === null ? "more" : plan(S).need + "X"} at ${wm} minutes. The limit ` +
      `is ${tp.cap}X, so the stop loss stays under your $${STAKE.toFixed(2)} stake. ` +
      `The board waits for a bigger move.`;
  const wp = $("windows");
  if (wp) wp.textContent = windowPick(S);   // which window can pay the most now
  const gl = $("goal");
  if (gl) gl.textContent = goalLine(S);     // what the goal needs
  const slBtn = $("slauto");
  if (slBtn) {
    slBtn.textContent = stop.auto ? "Stop follows the target ✓" : "Match stop to target";
    slBtn.className = stop.auto ? "on" : "";
  }
  // The normal move for the picked window, and a warning when the target is far bigger than it.
  const reach = tp.reach, el = $("reach"), mv = reach === null ? null : reach.toFixed(2);
  if (reach === null) {
    el.className = "";
    el.textContent = `Normal ${wm}-minute move: waiting for candles.`;
  } else if (tp.pct > 2 * reach) {
    el.className = "warn";
    el.textContent = `⚠ Normal ${wm}-minute move for ${coin}: ${mv}%. The ${tp.pct.toFixed(2)}% target ` +
      `needs ${(tp.pct / reach).toFixed(0)} times that move, so it will almost never be reached. ` +
      `The board will not open a trade for it.`;
  } else if (tp.pct > reach) {
    el.className = "";
    el.textContent = `Normal ${wm}-minute move for ${coin}: ${mv}%. The ${tp.pct.toFixed(2)}% target ` +
      `is above it, so the board will not open a trade for it.`;
  } else {
    el.className = "";
    el.textContent = `Normal ${wm}-minute move for ${coin}: ${mv}%. The ${tp.pct.toFixed(2)}% target ` +
      `is inside it, so the board will hunt for it.`;
  }
  $("log").innerHTML = S.log.slice(0, 20).map(e => `<tr><td>${new Date(e.t + M).toLocaleTimeString()}</td><td>${Number(e.price)}</td><td>${e.call || "-"}</td><td>${e.right === null ? "skipped" : e.right ? "✅ right" : "❌ wrong"}</td></tr>`).join("");
  $("fills").innerHTML = S.trades.length ? S.trades.slice(0, 15).map(e => {
    const note = e.pnlPct === undefined ? "" :
      `${sgn(e.pnlPct)} raw, ${netAll(e.pnlPct, e.lev)}` +
      (e.lateSec === null ? "" : `, ${Math.abs(e.lateSec)}s ${e.lateSec >= 0 ? "late" : "early"}`) +
      (e.why ? ` — ${e.why}` : "") +
      (typeof e.runPct === "number"
        ? ` (best ${e.runPct.toFixed(2)}% in ${Math.round((e.runUntil - e.openT) / M)} min)`
        : " (run not measured yet)");
    return `<tr><td>${new Date(e.closeT).toLocaleTimeString()}</td><td>close ${e.side}</td>` +
      `<td>${Number(e.closePx)}</td><td>${note}</td></tr>`;
  }).join("") : `<tr><td colspan="4">No closed trades yet.</td></tr>`;
  draw();
}

if (typeof document !== "undefined") {
  const $ = id => document.getElementById(id);
  const coin = () => { const s = $("coin").value.trim(); return s.includes(":") ? s : s.toUpperCase(); };
  const stop = () => { run++; clearTimeout(timer); clearInterval(scanTimer); };
  $("stop").onclick = () => { stop(); $("now").textContent = "Stopped."; };
  $("reset").onclick = () => { stop(); localStorage.removeItem("ml:" + coin()); $("now").textContent = "Forgotten."; $("stats").textContent = ""; $("log").innerHTML = ""; $("fills").innerHTML = ""; $("pos").textContent = ""; $("msg").textContent = ""; };
  const click = side => () => {
    if (!S) return $("now").textContent = "Press Start first.";
    save_(trade(S, side));        // trade() changes the state, save_ stores and redraws
  };
  $("buy").onclick = click("BUY");
  $("sell").onclick = click("SELL");
  // The one place that saves the state and redraws the page.
  const save_ = msg => {
    if (!S) return $("now").textContent = "Press Start first.";
    if (msg !== undefined) $("msg").textContent = msg;
    show(COIN);
    // show() puts the derived target and stop back into the fields, so save after it.
    localStorage.setItem("ml:" + COIN, JSON.stringify(S));
  };
  const settings = () => {           // read the fields into the state
    S.auto = $("mode").value === "auto";
    const auto = !!S.cfg.slAuto;
    const wait = suggestSl(takeProfit(S).pct);          // the stop the plan suggests
    const sl = auto ? wait : Math.max(0.02, +$("sl").value || wait);
    const goal = goalOf(S);
    S.cfg = { thr: Math.min(99, Math.max(50, +$("thr").value || 60)),
      sl, slAuto: auto, goal };
    if (auto) $("sl").value = sl;     // the stop box shows the value that follows the target
  };
  const setCfg = () => {
    if (!S) return $("now").textContent = "Press Start first.";
    settings();
    const tp = takeProfit(S);
    save_((S.auto
      ? `Auto paper is on: it opens at a model score of ${S.cfg.thr}% or more, ` +
        `and closes at +${tp.pct.toFixed(2)}%, -${p3(S.cfg.sl)}% or on a strong opposite call.`
      : "Record only: press Buy or Sell yourself.") +
      ` Goal $${tp.goal.toFixed(2)} net at ${tp.lev}X in a ${tp.win}-minute window.`);
  };
  ["mode", "thr"].forEach(id => { $(id).onchange = setCfg; });
  // Your own stop turns the follower off, as you type it. The button turns it back on.
  const ownStop = () => {
    if (!S) return $("now").textContent = "Press Start first.";
    S.cfg.slAuto = false;
    setCfg();
  };
  $("sl").oninput = ownStop;
  $("sl").onchange = ownStop;
  $("slauto").onclick = () => {
    if (!S) return $("now").textContent = "Press Start first.";
    S.cfg.slAuto = true;
    settings();
    save_(`Stop loss follows the target: ${p3(S.cfg.sl)}% (${SL_RATIO} times the ` +
      `${takeProfit(S).pct.toFixed(2)}% target), so it moves when the target or the leverage changes.`);
  };
  // Profit goal: the net dollars you want above your stake. The model picks the
  // window and the leverage that pay it.
  document.querySelectorAll(".goalbtn").forEach(btn => { btn.onclick = () => {
    if (!S) return $("now").textContent = "Press Start first.";
    S.cfg.goal = +btn.dataset.g;
    settings();
    const tp = takeProfit(S), stop = stopLoss(S), auto = +btn.dataset.g === GOAL_AUTO;
    save_((auto
      ? `Goal auto: the board uses the biggest goal that works now, $${tp.goal.toFixed(2)}. `
      : `Goal $${tp.goal.toFixed(2)} net above your $${STAKE.toFixed(2)} stake: `) +
      (tp.fit
        ? `${tp.win} minutes at ${tp.lev}X, a ${tp.pct.toFixed(2)}% price move. ` +
          `Stop loss ${p3(stop.pct)}%.`
        : `not reachable now: the stop-loss limit is ${tp.cap}X. The board waits for a ` +
          "bigger move or a smaller goal."));
  }; });
  // Market picker: every coin, and every stock or commodity perp
  const fillPicker = async () => {
    try {
      const m = await markets(), sel = $("pick");
      const add = (label, list) => {
        const g = document.createElement("optgroup"); g.label = label;
        list.forEach(c => { const o = document.createElement("option");
          o.value = c.name; o.textContent = c.name; g.appendChild(o); });
        sel.appendChild(g);
      };
      add("Coins", byVolume(m.main, 80));
      add("Stocks and commodities", byVolume(m.xyz, 80));
      sel.onchange = () => { if (sel.value) { $("coin").value = sel.value; $("start").click(); } };
    } catch (e) { $("scoutstate").textContent = "(market list failed: " + e.message + ")"; }
  };
  costHelp();
  fillPicker();

  // The scout: watches many markets in the background and lists the loudest signals
  // Click a market name in a scout table to track it.
  const linkCoins = tb => {
    if (!tb) return;
    tb.querySelectorAll("a[data-coin]").forEach(a => { a.onclick = e => {
      e.preventDefault(); $("coin").value = a.dataset.coin; $("start").click(); }; });
  };
  const scan = async () => {
    if (scanning) return;
    scanning = true;
    $("scoutstate").textContent = "(scanning…)";
    try {
      const m = await markets();
      const list = byVolume(m.main, SCAN_MAIN).concat(byVolume(m.xyz, SCAN_XYZ));
      const rows = [], pays = [], want = S ? goalOf(S) : GOAL_AUTO;
      for (let i = 0; i < list.length; i += 6) {
        const part = await Promise.all(list.slice(i, i + 6).map(async c => {
          try {
            const k = await candles(c.name, 45);
            return { name: c.name, row: scanRow(c.name, k), k };
          } catch { return null; }
        }));
        part.forEach(x => {
          if (!x) return;
          if (x.row) rows.push(x.row);
          // A market goes in only if it pays the goal AND the model has a call for it.
          const fit = marketGoal(x.name, x.k, want), sig = callOf(S, x.k);
          if (fit && sig && sig.call) pays.push({ ...fit, ...sig });
        });
      }
      rows.sort((a, b) => b.worth - a.worth);
      pays.sort((a, b) => b.goal - a.goal || b.score - a.score || a.lev - b.lev);
      $("scoutstate").textContent = `(${rows.length} markets, ${new Date().toLocaleTimeString()})`;
      $("scout").innerHTML = rows.slice(0, 25).map(r =>
        `<tr><td><a href="#" data-coin="${r.name}" style="color:#7d9bff">${r.name}</a></td>` +
        `<td>${r.call === "BULL" ? "🟢 bull" : r.call === "BEAR" ? "🔴 bear" : "quiet"}</td>` +
        `<td>${r.r5 >= 0 ? "+" : ""}${r.r5.toFixed(2)}%</td><td>${r.move.toFixed(2)}%</td>` +
        `<td>${r.worth.toFixed(3)}%</td></tr>`).join("") ||
        `<tr><td colspan="5">No markets scanned yet.</td></tr>`;
      linkCoins($("scout"));
      // The goal scout: the markets that pay the goal now, for the same 45 minutes.
      const gs = $("goalscout");
      if (gs) gs.innerHTML = pays.slice(0, 20).map(h =>
        `<tr><td><a href="#" data-coin="${h.name}" style="color:#7d9bff">${h.name}</a></td>` +
        `<td>${h.call === "UP" ? "🟢" : "🔴"} ${callWord(h.call)}</td>` +
        `<td>${h.score}%</td><td>$${h.goal.toFixed(2)}</td>` +
        `<td>${h.w} min</td><td>${h.lev}X</td><td>${h.pct.toFixed(2)}%</td></tr>`).join("") ||
        `<tr><td colspan="7">No market pays the goal with a signal now.</td></tr>`;
      linkCoins(gs);
      const ge = $("goalscoute");
      if (ge) ge.textContent = `(${pays.length} of ${rows.length} markets, ` +
        `${new Date().toLocaleTimeString()})`;
    } catch (e) {
      $("scoutstate").textContent = "(scan failed: " + e.message + ")";
    } finally { scanning = false; }
  };

  $("start").onclick = async () => {
    stop(); const me = run, name = coin();
    COIN = name;
    $("now").textContent = "Learning...";
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem("ml:" + name)); } catch {}
    S = load(saved);
    $("mode").value = S.auto ? "auto" : "off";
    $("thr").value = S.cfg.thr;
    $("sl").value = p3(S.cfg.sl);
    let trained = !!saved;
    const tick = async () => {
      try {
        const c = await candles(name, trained ? 60 : $("hours").value * 60 + 35);
        if (me !== run) return;
        if (c.length < 31) throw new Error("not enough data for this symbol");
        CH = c;
        if (!trained) { pretrain(S, c); trained = true; }
        update(S, c);
        measureRuns(S);
        const a = auto(S);   // opens or closes a paper position by itself
        save_(a || undefined);
      } catch (e) { if (me === run) $("now").textContent = "Problem: " + e.message + " (retrying)"; }
      if (me === run) timer = setTimeout(tick, 20000);
    };
    tick();
    clearInterval(scanTimer);
    scan();                                     // scout now, then every minute
    scanTimer = setInterval(scan, 60000);
  };
}
if (typeof module !== "undefined") module.exports = { fresh, pretrain, update, trade, auto,
  closePos, openPos, takeProfit, scanRow, byVolume, load, windowRun, measureRuns, RUN, COST, netAll,
  typicalRun, CASES, roundTrip, nameOf, costHelp, sides,
  suggestSl, SL_RATIO, AUTO_MARGIN, AUTO_COST_HEADROOM, WINDOWS, winMin, normalMove, windowPick,
  p3, stopLoss, goalLine, plan, planGoal, goalRow, goalFit, marketGoal, callOf, callWord,
  goalOf, GOALS, GOAL_AUTO, levCap };
