const M = 60000, AHEAD = 5, RATE = 0.03, N = 8;
const RUN = AHEAD * 60000;               // fixed window to measure a trade's run: 5 minutes
const API = "https://api.hyperliquid.xyz/info";
const SCAN_MAIN = 25, SCAN_XYZ = 15;     // markets the scout watches, by volume
let timer = null, S = null, run = 0, CH = [], COIN = "BTC";
let MARKETS = null, scanTimer = null, scanning = false, portTimer = null;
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
// The stake is a constant here: $2. Leverage is not a setting: the model picks it.
const STAKE = 3;
const AUTO_TRADE_PAUSED = false;  // set to false when you want the board to trade
const GOALS = [0.2, 0.25, 0.5, 1];         // net dollars above the stake (default $0.20)
// The default goal is Auto: the model uses the biggest goal that works now, so the board
// does not sit idle behind a goal that the stop-loss limit makes unreachable.
const GOAL_AUTO = 0;
const MY_LEV_CAP = 10, MAX_NOTIONAL = 25, SLIP = 0.02;   // our own leverage and size caps
const CFG = { thr: 60, sl: 0.8, slAuto: true, goal: 0.2 };
// The default stop loss follows the target: 1 times the target price move (same as the
// target). One loss costs about one win. The stop box keeps your own value once you
// change it.
const SL_RATIO = 1;
// The auto target sits a little under the normal move of the picked window, so the hunt
// rule passes with a margin instead of on an exact-equal check.
const AUTO_MARGIN = 0.8;
// The auto target never goes under the round-trip cost: it stays 10% above it, so a win
// can pay.
const AUTO_COST_HEADROOM = 1.1;
// Move scout: the smallest net goal a reachable move may pay. A few cents is not worth
// a trade, so the move scout drops any market that cannot pay this much.
const MIN_MOVE_GOAL = 0.05;
const WINDOWS = [5, 10, 20];       // minutes a trade may take to reach its target
// The goal: the net dollars you want above the stake. GOAL_AUTO means the board picks
// the biggest goal that works now.
const goalOf = state => GOALS.includes(+state.cfg.goal) ? +state.cfg.goal : GOAL_AUTO;
// The window the model picks: the one that needs the least leverage for the goal.
const winMin = state => plan(state).w;
const suggestSl = pct => Math.min(100, Math.max(0.02, Math.round(SL_RATIO * pct * 1000) / 1000));
const p3 = x => String(+Number(x).toFixed(3));      // 0.075, 0.8, 12.5
const fresh = () => ({ w: Array(N).fill(0), log: [], pending: [], last: 0,
  pos: null, trades: [], auto: true, cfg: { ...CFG }, blockUntil: 0 });
function load(raw) {                 // older saved states have no pos, trades or auto
  const s = raw || fresh();
  s.log = s.log || []; s.pending = s.pending || [];
  s.pos = s.pos || null; s.trades = s.trades || [];
  // A trade with no window can never get a run measured, so it must not count.
  s.trades = s.trades.filter(t => t.runUntil);
  s.auto = s.auto === undefined ? true : !!s.auto; s.blockUntil = s.blockUntil || 0;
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
      (dex ? out.xyz : out.main).push({ name: a.name, vol: +(ctxs[i] && ctxs[i].dayNtlVlm) || 0,
        maxLev: Math.max(1, +(a.maxLeverage || MY_LEV_CAP)) });
    });
  }
  MARKETS = out;
  return out;
}
// The market's own leverage limit from Hyperliquid, or our cap if it is not loaded yet.
function maxLevOf(coin) {
  if (MARKETS) for (const list of [MARKETS.main, MARKETS.xyz])
    for (const m of list || []) if (m.name === coin) return Math.max(1, +m.maxLev || MY_LEV_CAP);
  return MY_LEV_CAP;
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

async function candles(coin, minutes, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const now = Date.now();
      const res = await fetch(API, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "candleSnapshot",
          req: { coin, interval: "1m", startTime: now - minutes * M, endTime: now } }) });
      if (res.status === 429) { await new Promise(r => setTimeout(r, 1500 + i * 1500)); continue; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      return (await res.json()).filter(k => k.T < now);   // finished candles only
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise(r => setTimeout(r, 1000 + i * 1000));
    }
  }
  throw new Error("HTTP 429");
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
function typicalRun(k, minutes = 5, side) {
  const n = Math.max(1, Math.round(minutes));
  if (!k || k.length < 31) return null;
  const w = k.slice(-Math.max(60, n * 4)), runs = [];
  for (let i = 0; i + n < w.length; i++) {
    const c = +w[i].c;
    let best = 0;
    for (let j = i + 1; j <= i + n; j++) {
      const move = side === "LONG" ? +w[j].h / c - 1
        : side === "SHORT" ? 1 - +w[j].l / c
        : Math.max(+w[j].h / c - 1, 1 - +w[j].l / c);
      best = Math.max(best, move * 100);
    }
    runs.push(best);
  }
  runs.sort((a, b) => a - b);
  return runs.length ? runs[Math.floor(runs.length / 2)] : null;
}
const normalMove = (state, side) => typicalRun(CH, winMin(state), side);   // for the picked window

// Set the size first, then check if the goal is reachable. Leverage is capped at
// MY_LEV_CAP, the position at MAX_NOTIONAL, and maxLev is the market's own limit from
// Hyperliquid. The round trip pays the taker cost plus SLIP, because entry and close
// are market orders. The stop is SL_RATIO times the target; it must stay inside half
// the liquidation distance, and its loss must stay under half the stake.
function sizeTrade(goal, side, w, k, maxLev) {
  if (!(goal > 0 && maxLev > 0)) return null;
  const lev = Math.floor(Math.min(maxLev, MY_LEV_CAP));
  const size = Math.min(STAKE * lev, MAX_NOTIONAL);
  const cost = COST.taker + SLIP;
  const pct = goal * 100 / size + cost;
  const stopPct = SL_RATIO * pct;
  const liqPct = 100 / lev - 50 / maxLev;   // approximate, isolated margin
  const loss = size * (stopPct + cost) / 100;
  const reach = typicalRun(k, w, side);
  const ok = reach !== null && pct <= AUTO_MARGIN * reach
          && stopPct <= 0.5 * liqPct && loss <= STAKE / 2;
  return { ok, lev, N: size, pct, stopPct, loss, reach };
}
// The side a trade will take: the side you picked, or the side of the model's call.
function planSide(state, side, k = CH) {
  if (side === "LONG" || side === "SHORT") return side;
  const q = k && k.length >= 31 ? callOf(state, k) : null;
  const call = q && q.call ? q.call : (latestCall() || {}).call;
  return call === "DOWN" ? "SHORT" : "LONG";
}
// The goal the plan uses: yours, or for auto the biggest goal that works now.
function planGoal(state, k = CH, side, maxLev) {
  const want = goalOf(state);
  if (want) return want;
  const sd = planSide(state, side, k);
  const ok = GOALS.slice().sort((a, b) => b - a).find(g => plan(state, g, k, sd, maxLev).fit);
  if (ok !== undefined) return ok;
  const mv = moveFit(COIN, k, maxLev, sd);
  return mv ? mv.goal : GOALS[0];
}

// What a market pays for one goal now, or null. Pure, so the goal scout can ask about
// any market without touching the board. The side must be the call's side.
function goalFit(name, k, goal, maxLev, side) {
  const sd = side === "SHORT" ? "SHORT" : "LONG";
  const fit = WINDOWS.map(w =>
    Object.assign({ w }, sizeTrade(goal, sd, w, k, maxLev || maxLevOf(name) || MY_LEV_CAP)))
    .filter(r => r.ok)
    .sort((a, b) => b.reach - a.reach || a.w - b.w)[0];
  if (!fit) return null;
  return { name, goal, side: sd, w: fit.w, lev: fit.lev, N: fit.N, pct: fit.pct,
    stopPct: fit.stopPct, loss: fit.loss, reach: fit.reach };
}
// Move scout: the best reachable move for a market. It takes the window with the
// biggest normal move that passes the risk rules and sets the target at AUTO_MARGIN of
// that move. The goal is the net dollars that move pays after the round-trip cost. Used
// when no fixed goal is reachable, so the board adjusts to the nearest move.
function moveFit(name, k, maxLev, side) {
  const sd = side === "SHORT" ? "SHORT" : "LONG";
  const ml = maxLev || maxLevOf(name) || MY_LEV_CAP;
  const lev = Math.floor(Math.min(ml, MY_LEV_CAP));
  const size = Math.min(STAKE * lev, MAX_NOTIONAL);
  const cost = COST.taker + SLIP;
  const liqPct = 100 / lev - 50 / ml;
  const best = WINDOWS.map(w => {
    const reach = typicalRun(k, w, sd);
    if (reach === null) return null;
    const pct = AUTO_MARGIN * reach;
    const stopPct = SL_RATIO * pct;
    const loss = size * (stopPct + cost) / 100;
    const ok = pct > AUTO_COST_HEADROOM * cost
      && stopPct <= 0.5 * liqPct && loss <= STAKE / 2;
    return { w, reach, pct, stopPct, loss, ok };
  }).filter(r => r && r.ok).sort((a, b) => b.reach - a.reach || a.w - b.w)[0];
  if (!best) return null;
  const goal = (best.pct - cost) * size / 100;
  if (goal < MIN_MOVE_GOAL) return null;   // do not open a trade for a few cents
  return { name, goal, side: sd, w: best.w, lev,
    N: size, pct: best.pct, stopPct: best.stopPct, loss: best.loss, reach: best.reach,
    move: true };
}
// The best goal a market pays now: your pinned goal, or the biggest that works. When
// no fixed goal works, Auto uses the move scout's nearest reachable move.
function marketGoal(name, k, want, maxLev, side) {
  const sd = side === "SHORT" ? "SHORT" : "LONG";
  if (want) return goalFit(name, k, want, maxLev, sd);
  return GOALS.slice().sort((a, b) => b - a)
    .map(g => goalFit(name, k, g, maxLev, sd)).filter(Boolean)[0]
    || moveFit(name, k, maxLev, sd);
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
// The same words as the goal scout table. "quiet" means no call, so the board would refuse it.
const callWord = call => call === "UP" ? "bull" : call === "DOWN" ? "bear" : "quiet";

// ---------- WALLET AND LEDGERS ----------
// One Hyperliquid account holds the money. The board keeps a ledger for each section,
// so each section has its own start, its own closed trades and its own balance. The
// ledgers are bookkeeping only: they read the account value and never move funds.
const WALLET_KEY = "ml:wallet", LEDGER_KEY = "ml:ledgers";
const WALLET_NETS = { mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info" };
const LED_START = 20;                 // dollars each paper ledger starts with
// The real line is money the signer really moved. It starts at 0, because its balance is
// the real profit or loss, and it is the only line the account value can be compared with.
// A paper line is a plan: its dollars are not in the account.
const LEDGERS = [
  { id: "scalper", name: "Scalper", hint: "your Buy/Sell fills and auto paper" },
  { id: "portfolio", name: "Portfolio (paper)", hint: "paper trades the goal scout finds" },
  { id: "real", name: "Portfolio (real)", hint: "money the signer really moved", start: 0 },
  { id: "maker", name: "Market maker", hint: "resting quotes" }];
const WALLET_DEFAULT_ADDR = "0x2f6450F0A9AD4418360800e56Cf5cABfae926327";
const WALLET_VER_KEY = "ml:wallet:ver", WALLET_VER = "hyperliquids";
const walletFresh = () => ({ addr: WALLET_DEFAULT_ADDR, net: "mainnet" });
const ledgersFresh = () => Object.fromEntries(LEDGERS.map(l =>
  [l.id, { start: l.start !== undefined ? l.start : LED_START, net: 0, n: 0 }]));
function jsonIn(key, make) {
  try { const o = JSON.parse(localStorage.getItem(key));
    return o && typeof o === "object" ? o : make(); } catch { return make(); }
}
const walletLoad = () => { let w = jsonIn(WALLET_KEY, walletFresh);
  let ver = null; try { ver = localStorage.getItem(WALLET_VER_KEY); } catch {}
  // One-time reset: drop a wallet saved before this account and use the new one.
  if (ver !== WALLET_VER) {
    w = walletFresh();
    try { localStorage.setItem(WALLET_KEY, JSON.stringify(w));
      localStorage.setItem(WALLET_VER_KEY, WALLET_VER); } catch {}
  }
  return { addr: /^0x[0-9a-f]{40}$/i.test(w.addr || "") ? w.addr : "",
    net: w.net === "testnet" ? "testnet" : "mainnet" }; };
function ledgerLoad() {
  const raw = jsonIn(LEDGER_KEY, ledgersFresh), out = ledgersFresh();
  LEDGERS.forEach(l => { const r = raw[l.id];
    if (r) out[l.id] = { start: +r.start || 0, net: +r.net || 0, n: +r.n || 0 }; });
  return out;
}
let WALLET = walletLoad(), LEDGER = ledgerLoad();
let walletVal = null, walletErr = "";
const walletSave = () => { try { localStorage.setItem(WALLET_KEY, JSON.stringify(WALLET)); } catch {} };
const ledgerSave = () => { try { localStorage.setItem(LEDGER_KEY, JSON.stringify(LEDGER)); } catch {} };
// A closed trade pays into the ledger of its own section.
function ledgerAdd(id, net) {
  const l = LEDGER[id];
  if (!l || !isFinite(net)) return;
  l.net = Math.round((l.net + net) * 100) / 100; l.n += 1;
  ledgerSave(); walletShow();
}
const ledgerBal = id => LEDGER[id] ? LEDGER[id].start + LEDGER[id].net : 0;
// Read the account value of the one wallet. No key and no order: this call is public.
async function walletRead() {
  if (!WALLET.addr) { walletVal = null; walletErr = ""; walletShow(); return; }
  try {
    const res = await fetch(WALLET_NETS[WALLET.net], { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "clearinghouseState", user: WALLET.addr }) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const d = await res.json();
    walletVal = +(((d || {}).marginSummary || {}).accountValue || 0);
    walletErr = "";
  } catch (e) { walletVal = null; walletErr = e.message; }
  walletShow();
}
function walletShow() {
  if (typeof document === "undefined") return;
  const tb = document.getElementById("wledgers"), st = document.getElementById("wstat");
  if (!tb) return;
  if (!tb.dataset.built) {          // build the rows once, so typing a start keeps the focus
    tb.innerHTML = LEDGERS.map(l =>
      `<tr><td>${l.name}<br><span class="hint">${l.hint}</span></td>` +
      `<td>$<input class="ledstart" data-id="${l.id}" type="number" step="1" min="0" value="${LEDGER[l.id].start}"></td>` +
      `<td id="wn_${l.id}"></td><td id="wv_${l.id}"></td><td id="wb_${l.id}"></td></tr>`).join("");
    tb.dataset.built = "1";
    tb.querySelectorAll("input.ledstart").forEach(inp => {
      inp.onchange = () => { LEDGER[inp.dataset.id].start = Math.max(0, +inp.value || 0);
        ledgerSave(); walletShow(); };
    });
  }
  LEDGERS.forEach(l => {
    const e = LEDGER[l.id];
    const n = document.getElementById("wn_" + l.id);
    if (n) n.textContent = `${e.n} closed`;
    const v = document.getElementById("wv_" + l.id);
    if (v) { v.textContent = money(e.net); v.className = e.net >= 0 ? "yes" : "no"; }
    const b = document.getElementById("wb_" + l.id);
    if (b) b.textContent = "$" + (e.start + e.net).toFixed(2);
  });
  if (!st) return;
  // Only the real line is in the account. The paper lines are plans, so they are shown
  // apart and never added to the real dollars.
  const real = LEDGER.real.net, realN = LEDGER.real.n;
  const paper = LEDGERS.filter(l => l.id !== "real").reduce((a, l) => a + LEDGER[l.id].net, 0);
  st.textContent = !WALLET.addr
    ? "(no address yet)"
    : walletErr ? `(read failed: ${walletErr})`
      : walletVal === null ? "(reading the account...)"
        : `Account $${walletVal.toFixed(2)} on ${WALLET.net}. Real ${money(real)} net on ` +
          `${realN} closed, paper ${money(paper)} on the rest. The paper dollars are not ` +
          "in the account.";
  scoutShow();
}

// ---------- REAL ORDERS (mainnet, off by default) ----------
// The page holds no key. A small local signer (signer.py) holds the API wallet key on
// 127.0.0.1 and signs the order. When Live is on, a new portfolio trade sends a real
// market order, and its close sends a real close. The signer clamps the leverage to the
// market's own cap and the order to LIVE_MAX_NOTIONAL, so a paper goal is not a real goal.
const LIVE_KEY = "ml:live";
const LIVE_URL = (typeof location !== "undefined" && location.hostname && location.hostname !== "127.0.0.1" && location.hostname !== "localhost")
  ? location.origin : "http://127.0.0.1:8787";
const liveFresh = () => ({ on: false, tok: "", url: LIVE_URL, warned: {} });
function liveLoad() {
  const o = jsonIn(LIVE_KEY, liveFresh);
  return { on: !!o.on, tok: String(o.tok || ""),
    url: /^http:\/\/127\.0\.0\.1:\d+$/.test(o.url || "") ? o.url : LIVE_URL,
    warned: o.warned && typeof o.warned === "object" ? o.warned : {} };
}
let LIVE = liveLoad(), LIVE_H = null, LIVE_ERR = "";
// On the server copy the signer injects the token, so Live turns on by itself there.
if (typeof window !== "undefined" && window.__LIVE_TOKEN__) {
  LIVE.on = true; LIVE.tok = window.__LIVE_TOKEN__; LIVE.url = LIVE_URL; liveSave();
}
function liveSave() { try { localStorage.setItem(LIVE_KEY, JSON.stringify(LIVE)); } catch {} }
let LIVE_MSG_AT = 0;
function liveMsg(text) {
  LIVE_MSG_AT = Date.now();
  if (typeof document === "undefined") return;
  const m = document.getElementById("livemsg");
  if (m) m.textContent = text;
}
// Pause live (real) trading: flip the switch off, save it, and say why. Used when a
// trade is missing the price, target or stop it needs, so we never treat it as won.
function pauseLive(reason) {
  const wasOn = LIVE.on;
  if (wasOn) { LIVE.on = false; liveSave(); liveMsg(reason ? ("Live paused: " + reason) : "Live paused."); }
  liveShow();
}
// One call to the signer. It answers even when it refuses the order, with ok: false.
async function liveApi(path, body, ms = 15000) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(LIVE.url + path, { method: body ? "POST" : "GET",
      headers: Object.assign({ "x-signer-token": LIVE.tok },
        body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "HTTP " + res.status);
    return d;
  } finally { clearTimeout(t); }
}
// Ask the signer who it is. Shown beside the heading, so you see the network and the caps.
async function liveCheck() {
  if (!LIVE.tok) { LIVE_ERR = "no token"; LIVE_H = null; liveShow(); return null; }
  try {
    LIVE_H = await liveApi("/health");
    LIVE_ERR = "";
    // Connect the wallet box to the account the signer uses, so both show one address.
    if (LIVE_H && LIVE_H.account &&
        String(WALLET.addr).toLowerCase() !== String(LIVE_H.account).toLowerCase()) {
      WALLET.addr = String(LIVE_H.account); walletSave(); walletRead();
    }
  } catch (e) { LIVE_H = null; LIVE_ERR = e.message || "no signer"; }
  liveShow();
  if (LIVE_H) liveSync();          // the first check also settles the real positions
  return LIVE_H;
}
function liveShow() {
  if (typeof document === "undefined") return;
  const on = document.getElementById("liveon"), tok = document.getElementById("livetok");
  if (on && on.checked !== LIVE.on) on.checked = LIVE.on;
  if (tok && document.activeElement !== tok) tok.value = LIVE.tok;
  const st = document.getElementById("livestat");
  if (!st) return;
  if (!LIVE.on) { st.textContent = "(off, paper only)"; scoutShow(); return; }
  if (LIVE_ERR) { st.textContent = `(on, but the signer says: ${LIVE_ERR})`; scoutShow(); return; }
  if (!LIVE_H) { st.textContent = "(on, asking the signer...)"; scoutShow(); return; }
  st.textContent = `(on: ${LIVE_H.network}, signer ${String(LIVE_H.signer).slice(0, 8)}…, ` +
    `max $${(+LIVE_H.maxNotional).toFixed(0)} per order, ${LIVE_H.open.length} real ` +
    `position${LIVE_H.open.length === 1 ? "" : "s"})`;
  scoutShow();
}
// The target and the stop of a trade at a fill price: apply the planned pct and stopPct
// to that price. Do not recalculate them from a new size or cost.
function levelsAt(t, px) {
  const pct = t.pct, stopPct = t.stopPct, up = t.side === "LONG";
  return { entry: px, pct, stopPct,
    target: px * (up ? 1 + pct / 100 : 1 - pct / 100),
    stop: px * (up ? 1 - stopPct / 100 : 1 + stopPct / 100) };
}
// A real market order for a trade that just opened. The plan set the size first, so the
// order asks for that same size and leverage. The target and the stop use the planned
// pct and stopPct on the real fill price, without recalculating them.
const LIVE_IN_FLIGHT = new Set();
async function liveOpen(t) {
  if (!LIVE.on || !t || t.realOn || t.real) return;
  // Single-order guard: block only the same coin's in-flight order.
  if (LIVE_IN_FLIGHT.has(t.coin)) return;
  t.realOn = true;
  LIVE_IN_FLIGHT.add(t.coin);
  liveMsg(`Sending a real ${t.coin} ${t.side}...`);
  try {
    // Check the free margin for the planned size. Do not shrink the order: a smaller
    // size cannot pay the goal the plan checked.
    const notional = +(t.N || STAKE * t.lev);
    let orderLev = Math.max(1, +t.lev || 1);
    try {
      const h = await liveApi("/health");
      const pd = await liveApi("/positions");
      const acct = +(h.accountValue || 0);
      const used = (pd.open || []).reduce((a, p) => a + (Math.abs(+p.positionValue || 0) / Math.max(1, +p.lev || 1)), 0);
      const free = Math.max(0, acct - used - 0.1);
      const maxN = +(h.maxNotional || (LIVE_H && LIVE_H.maxNotional) || MAX_NOTIONAL);
      const minN = +(h.minNotional || (LIVE_H && LIVE_H.minNotional) || 10.5);
      try {
        const meta = await liveApi("/meta?coin=" + encodeURIComponent(t.coin));
        if (meta && meta.maxLeverage) orderLev = Math.min(orderLev, +meta.maxLeverage);
      } catch (e) { /* meta is optional; the signer checks the cap again */ }
      if (notional > maxN)
        throw new Error(`the order is $${notional.toFixed(2)}, above the signer cap of $${maxN.toFixed(2)}`);
      if (notional < minN)
        throw new Error(`$${notional.toFixed(2)} is under the $${minN.toFixed(2)} minimum order`);
      if (notional > free * orderLev)
        throw new Error(`not enough free margin (free ~$${free.toFixed(2)}, need ~$${(notional / orderLev).toFixed(2)} at ${orderLev}X)`);
    } catch (e) {
      const m = String(e && e.message || e);
      if (m.includes("not enough free margin") || m.includes("above the signer cap") ||
          m.includes("minimum order")) throw e;
      // A health/positions/meta failure still tries the order; the signer has its own caps.
    }
    const d = await liveApi("/order", { coin: t.coin, side: t.side, notional, lev: orderLev,
      stopPct: t.stopPct });
    if (!d.ok) throw new Error(d.now || d.error || "the signer refused it");
    const px = +(d.avgPx || d.px || d.mid), N = +(d.notional || 0), gotLev = +(d.lev || orderLev || 1);
    if (!(px > 0) || !(N > 0)) throw new Error("the signer gave no fill price or size");
    t.real = { sz: d.sz, notional: N, lev: gotLev, px, at: Date.now() };
    Object.assign(t, levelsAt(t, px));
    if (d.stop) t.stop = +d.stop;
    t.stopSet = !!(d.stop || d.stopOid);
    t.realOn = false; portSave(); portShow();
    const stopNote = t.stopSet ? ", stop on exchange" :
      (d.stopErr ? `, stop FAILED: ${d.stopErr}` : ", stop pending");
    liveMsg(`Real ${t.coin} ${t.side}: ${d.now} ($${N.toFixed(2)} at ${gotLev}X` +
      (d.capped ? ", held by the caps" : "") + `). Target ${p3(t.pct)}% ` +
      `(${pxS(t.target)}), stop ${p3(t.stopPct)}% (${pxS(t.stop)}), ` +
      `risk ${money(-N * t.stopPct / 100)}${stopNote}.`);
  } catch (e) {
    t.realOn = false; t.realErr = e.message; portSave();
    liveMsg(`Real order failed on ${t.coin}: ${e.message}`);
    // A failed real order leaves no position, so drop the paper trade and free the slot.
    const idx = PORT.open.findIndex(x => x === t || (x.coin === t.coin && x.openT === t.openT));
    if (idx >= 0) { PORT.open.splice(idx, 1); portSave(); portShow(); }
  } finally { LIVE_IN_FLIGHT.delete(t.coin); }
  liveShow();
}
// Close the real position of a paper trade that just closed.
async function liveClose(t) {
  if (!t || !t.real) return;     // pausing stops new orders, not exits
  liveMsg(`Closing the real ${t.coin}...`);
  try {
    const d = await liveApi("/close", { coin: t.coin });
    if (!d.ok) throw new Error((d.closed && d.closed[0] && d.closed[0].now) || d.error || "refused");
    t.realClosed = true; t.stopSet = false; t.stopErr = ""; portSave();
    liveMsg(`Real ${t.coin} closed: ${d.closed[0] ? d.closed[0].now : "done"}.`);
  } catch (e) {
    t.realErr = e.message; portSave();
    liveMsg(`Real close failed on ${t.coin}: ${e.message}. Close it on Hyperliquid.`);
  }
  liveShow();
}
// Put the stop order on the exchange for a board trade. /order places it at the fill,
// but a failed stop, a reload or a size change gets it here again. Own and adopted
// trades never get a board stop.
async function ensureStop(t) {
  if (!t || !t.real || t.own || (t.real && t.real.adopted)) return false;
  if (!(t.stop > 0) || t.stopSet) return !!t.stopSet;
  try {
    const d = await liveApi("/stop", { coin: t.coin, stopPx: t.stop });
    if (!d.ok) throw new Error(d.now || d.error || "refused");
    if (d.stop) t.stop = +d.stop;
    t.stopSet = true; t.stopErr = ""; portSave();
    return true;
  } catch (e) {
    t.stopErr = e.message;
    return false;
  }
}
// A ready board trade for a real position the board does not know: a lost order reply, a
// page reload, or an order you placed yourself. The entry price comes from the exchange.
function portAdopt(p, now = Date.now()) {
  if (SKIP_COINS.has(p.coin)) return null;   // ETH is never adopted
  const px = +p.entryPx, N = Math.abs(+p.positionValue || 0), lev = Math.max(1, +p.lev || 1);
  if (!(px > 0) || !(N > 0)) return null;
  // An adopted position keeps its own exit rule. It gets no target and no stop, so the
  // board can never close it at a stop you never chose. It closes only when you press
  // Close on its row, or when the real position is already gone. It never eats a
  // portfolio slot, and it does not use the time window, because you chose the entry.
  const t = { coin: p.coin, side: +p.szi > 0 ? "LONG" : "SHORT", goal: null, lev, w: 20,
    score: null, pct: 0, stopPct: 0, entry: px, openT: now, own: true, target: null, stop: null,
    why: "adopted a real position you entered; the board will not close it",
    real: { sz: Math.abs(+p.szi), notional: N, lev, px, at: now, adopted: true } };
  PORT.open.push(t); portSave(); portShow();
  return t;
}
// A board trade closed within the last two minutes: its real close may still be in flight,
// so the check does not adopt it back as a new position.
const liveSkip = coin => {
  const t = (LIVE.closed || {})[coin];
  return !!t && Date.now() - t < 120000;
};
function liveSkipSet(coin) {
  LIVE.closed = LIVE.closed || {}; LIVE.closed[coin] = Date.now(); liveSave();
}
let LIVE_SYNCING = false;
// Compare the real positions with the board's open trades on every check. A real position
// with no trade is adopted, or closed when the board cannot price it. A trade with no real
// position is closed here too. The line under the box says what changed.
async function liveSync() {
  if (!LIVE.on || !LIVE.tok || LIVE_SYNCING) return null;
  LIVE_SYNCING = true;
  const notes = [];
  let found = 0;
  try {
    const d = await liveApi("/positions");
    const pos = new Map((d.open || []).map(p => [p.coin, p]));
    found = pos.size;
    // 1. Every board trade with a real position must still have it, on its own side.
    for (const t of PORT.open.slice()) {
      if (!t.real) continue;
      const p = pos.get(t.coin);
      if (!p) {
        if (liveSkip(t.coin)) continue;
        if (t.stopSet || t.stop > 0) {
          try { await liveApi("/cancel", { coin: t.coin }); } catch (e) {}
        }
        t.stopSet = false;
        portClose(t, t.now || t.entry, "no real position: closed outside the board");
        liveSkipSet(t.coin);
        notes.push(`${t.coin}: the real position was gone, so the board closed the trade`);
        continue;
      }
      const side = +p.szi > 0 ? "LONG" : "SHORT", N = Math.abs(+p.positionValue || 0);
      if (side !== t.side) {
        if (t.own || (t.real && t.real.adopted)) {   // your own trade: follow the exchange and leave it open
          t.side = side; t.real.sz = Math.abs(+p.szi);
          portSave(); portShow();
          notes.push(`${t.coin}: you flipped it, so the board took the real side`);
          pos.delete(t.coin);
          continue;
        }
        liveSkipSet(t.coin);
        portClose(t, t.now || t.entry, "real side did not match: closed by the board");
        notes.push(`${t.coin}: the real side did not match, so the board closed it`);
        continue;
      }
      // The exchange is the truth about size. Your own trade keeps its own exit rule, so
      // only its size follows. A board trade also places its stop again for the new size.
      if (N > 0 && Math.abs(N - t.real.notional) > Math.max(0.5, 0.02 * t.real.notional)) {
        const lev = Math.max(1, +p.lev || t.real.lev);
        t.real.notional = N; t.real.lev = lev; t.real.sz = Math.abs(+p.szi);
        t.stopSet = false;        // the old stop has the old size
        portSave(); portShow();
        notes.push(`${t.coin}: the real size is $${N.toFixed(2)}, so the board took it`);
      }
      // A board trade must have its stop on the exchange. Place it if the open request
      // could not, or after the size changed.
      if (t.stop > 0 && !t.stopSet && await ensureStop(t))
        notes.push(`${t.coin}: stop order placed at ${pxS(t.stop)}`);
      pos.delete(t.coin);
    }
    // 2. Every real position must have a board trade. Adopt it, or close it.
    for (const [coin, p] of pos) {
      if (liveSkip(coin)) continue;
      if (SKIP_COINS.has(coin)) {       // ETH is yours: warn, never adopt or close
        LIVE.warned = LIVE.warned || {};
        if (!LIVE.warned[coin]) {
          LIVE.warned[coin] = true; liveSave();
          notes.push(`${coin}: the board does not adopt or close this market; manage it yourself`);
        }
        continue;
      }
      const t = portAdopt(p);
      if (t) { notes.push(`${coin}: adopted the real position ($${Math.abs(+p.positionValue).toFixed(2)})`); continue; }
      try {
        await liveApi("/close", { coin }); liveSkipSet(coin);
        notes.push(`${coin}: no entry price to plan from, so the board closed it`);
      } catch (e) { notes.push(`${coin}: could not be adopted or closed (${e.message})`); }
    }
  } catch (e) {
    notes.push(`the check failed: ${e.message}`);
  } finally { LIVE_SYNCING = false; }
  if (notes.length) liveMsg(notes.join(". ") + ".");
  else if (Date.now() - LIVE_MSG_AT > 15000)
    liveMsg(found ? `${found} real position${found === 1 ? "" : "s"}, and the board matches ` +
      `${found === 1 ? "it" : "them"}.` : "No real position, and no real trade missing.");
  portShow();
  return notes;
}

// Close a real position the board adopted from your own entry. You decide the exit, so the
// board sends the close only when you press the button.
async function closeOwn(coin) {
  const t = PORT.open.find(x => x.coin === coin && x.real && x.real.adopted);
  if (!t || CLOSING.has(coin)) return null;
  CLOSING.add(coin);
  liveMsg(`Closing the real ${coin}...`);
  try {
    const d = await liveApi("/close", { coin });
    if (!d.ok) throw new Error((d.closed && d.closed[0] && d.closed[0].now) || d.error || "refused");
    liveSkipSet(coin);
    t.realClosed = true;
    portClose(t, t.now || t.entry, "closed by you");
    liveMsg(`Real ${coin} closed: ${d.closed[0] ? d.closed[0].now : "done"}.`);
    return true;
  } catch (e) {
    liveMsg(`Close failed on ${coin}: ${e.message}. Close it on Hyperliquid.`);
    return false;
  } finally { CLOSING.delete(coin); }
}

async function liveCloseAll() {
  liveMsg("Closing every real position...");
  try {
    const d = await liveApi("/close-all", {});
    const list = (d.closed || []).map(c => `${c.coin}: ${c.now}`).join("; ");
    liveMsg(list || d.error || "no open position");
  } catch (e) { liveMsg(`Close all failed: ${e.message}`); }
  liveCheck();
}

// ---------- PORTFOLIO (paper) ----------
// The goal scout finds markets that pay the goal now. The portfolio opens a paper trade
// on the best of them by itself, and closes it at the goal (take profit) or at the stop.
// One trade at a time for now. Set PORT_MAX to 4 for one trade plus three extra.
const PORT_MAX = 4;
const SKIP_COINS = new Set(["ETH"]);   // never adopt or scout ETH; the user trades it by hand
const PORT_COOLDOWN = 5 * M;           // a coin that just closed waits before a new trade
const PORT_KEY = "ml:portfolio";
const PORT_DONE_MAX = 30;
const portFresh = () => ({ open: [], done: [] });
// A trade saved before this change may be an adopted position. Keep its own exit rule:
// no target and no stop, so it never auto-closes.
function portNormalize(t) {
  if (!t || !t.coin || !t.entry) return null;
  if (t.real && t.real.adopted && (!t.target || !t.stop)) {
    t.own = true; t.goal = null; t.target = null; t.stop = null;
  }
  return (t.own || (t.target && t.stop)) ? t : null;
}
// Adopted positions are yours, not the board's: they carry no target and no stop and
// never auto-close. They also take no portfolio slot. A slot is used only by a trade
// the board opened (paper or real), so a real position you entered by hand does not
// stop the portfolio trading.
const portSlotCount = () => PORT.open.filter(t => !t.own && !(t.real && t.real.adopted)).length;
// Old bug: a trade with no exit price was read as price 0 and closed as "goal reached".
// Remove those false records and give the real ledger their dollars back, once.
const CLEAN_KEY = "ml:clean:goal0";
function dropFalseCloses(list) {
  const bad = [], keep = [];
  for (const d of list || []) {
    if (!d) continue;
    if (d.why === "goal reached" && !(d.exit > 0)) bad.push(d); else keep.push(d);
  }
  const real = bad.filter(d => d.real);
  if (real.length && LEDGER.real) {
    let done = false;
    try { done = localStorage.getItem(CLEAN_KEY) === "1"; } catch {}
    if (!done) {
      LEDGER.real.net = Math.round((LEDGER.real.net -
        real.reduce((a, d) => a + (+d.net || 0), 0)) * 100) / 100;
      LEDGER.real.n = Math.max(0, LEDGER.real.n - real.length);
      ledgerSave();
      try { localStorage.setItem(CLEAN_KEY, "1"); } catch {}
    }
  }
  return keep;
}
function portLoad() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(PORT_KEY)); } catch {}
  const p = raw && Array.isArray(raw.open) ? raw : portFresh();
  p.open = (p.open || []).map(portNormalize).filter(Boolean);
  p.done = dropFalseCloses(p.done).slice(0, PORT_DONE_MAX);
  return p;
}
let PORT = portFresh();
PORT = portLoad();
let SCOUT = new Map();               // last goal-scout rows, by market name
function portSaveLocal() { try { localStorage.setItem(PORT_KEY, JSON.stringify(PORT)); } catch {} }
function portSave() {
  portSaveLocal();
  // Share the portfolio and the last scout results with the server so a visitor's page
  // can follow the bot's trades and see which markets the scout found.
  try {
    const payload = Object.assign({}, PORT, { scout: Array.from(SCOUT.values()) });
    fetch(LIVE.url + "/state", {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" },
        LIVE.tok ? { "x-signer-token": LIVE.tok } : {}),
      body: JSON.stringify(payload)
    }).catch(() => {});
  } catch {}
}
function statePull() {
  try {
    fetch(LIVE.url + "/state")
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (d && Array.isArray(d.open)) {
          PORT.open = (d.open || []).map(portNormalize).filter(Boolean);
          PORT.done = dropFalseCloses(d.done).slice(0, PORT_DONE_MAX);
          portSaveLocal();
          try { portShow(); } catch {}
        }
        if (d && Array.isArray(d.scout)) {
          SCOUT = new Map(d.scout.map(h => [h.name, h]));
          try { scoutRender(d.scout); } catch {}
        }
      }).catch(() => {});
  } catch {}
}
// The goal scout keeps its last rows so the Buy/Sell buttons can open one by name.
function scoutMsg(text) {
  if (typeof document === "undefined") return;
  const el = document.getElementById("scoutmsg");
  if (el) el.textContent = text || "";
}
// Wallet key and address for this section: the key stays in .env.local, the address is
// read from the wallet box. The line shows whether real orders are on and who signs.
function scoutWalletLine() {
  const short = a => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;
  const w = WALLET.addr ? `Wallet ${short(WALLET.addr)}` : "Wallet address not set";
  if (!LIVE.on) return w + " · real orders off (paper only)";
  if (LIVE_ERR) return w + ` · signer: ${LIVE_ERR}`;
  if (!LIVE_H) return w + " · asking the signer…";
  const acct = LIVE_H.account ? `account ${short(LIVE_H.account)}` : "HL_ACCOUNT_ADDRESS missing in .env.local";
  return w + ` · signer ${LIVE_H.network}, ${acct}, max $${(+LIVE_H.maxNotional).toFixed(0)}/order`;
}
function scoutShow() {
  if (typeof document === "undefined") return;
  const el = document.getElementById("scoutwallet");
  if (el) el.textContent = scoutWalletLine();
}
// Draw the goal scout table from a list of paying markets. Used by scan() and by
// statePull(), so a visitor's page shows the same markets the server's bot found.
function scoutRender(pays) {
  if (typeof document === "undefined") return;
  const gs = document.getElementById("goalscout");
  if (!gs) return;
  gs.innerHTML = (pays || []).slice(0, 20).map(h =>
    `<tr><td><a href="#" data-coin="${h.name}" style="color:#7d9bff">${h.name}</a></td>` +
    `<td>${h.call === "UP" ? "🟢" : "🔴"} ${callWord(h.call)}</td>` +
    `<td>${h.score}%</td><td>$${(+h.goal).toFixed(2)}${h.move ? "*" : ""}</td>` +
    `<td>${h.w} min</td><td>${h.lev}X</td><td>${(+h.pct).toFixed(2)}%</td>` +
    `<td><button class="goalbtn buy" data-buycoin="${h.name}" data-side="LONG">Buy</button>` +
    `<button class="goalbtn sell" data-buycoin="${h.name}" data-side="SHORT">Sell</button></td></tr>`).join("") ||
    `<tr><td colspan="8">No market has a reachable move and a model call now.</td></tr>`;
  gs.onclick = e => {
    const b = e.target.closest("button[data-side]");
    if (b) portPick(b.dataset.buycoin, b.dataset.side);
  };
  // link coin names
  gs.querySelectorAll("a[data-coin]").forEach(a => { a.onclick = e => {
    e.preventDefault(); const c = document.getElementById("coin"); if (c) c.value = a.dataset.coin; };
  });
}

// Open one trade on a goal-scout market. Only when a slot is free and the market
// has no open trade. The plan is frozen at the fill: target, stop and leverage stay.
// sidePick lets Buy/Sell pick LONG or SHORT yourself; with no pick it follows the call.
function portOpen(h, now = Date.now(), sidePick) {
  // Single-order guard: one order per coin at a time, and no order while that coin's
  // real order is still in flight or just closed inside the cooldown.
  if (!h || !h.px || portSlotCount() >= PORT_MAX) return false;
  // Do not open a real trade the signer will refuse for being under its minimum.
  const minN = +(LIVE_H && LIVE_H.minNotional) || 10.5;
  if (LIVE.on && (+(h.N) || STAKE * (h.lev || 10)) < minN) return false;
  if (PORT.open.some(t => t.coin === h.name)) return false;
  // Cooldown uses this coin's latest close, not any older close.
  const lastClose = PORT.done
    .filter(d => d.coin === h.name)
    .reduce((a, d) => Math.max(a, +d.closeT || 0), 0);
  if (lastClose && now - lastClose < PORT_COOLDOWN) return false;
  const picked = sidePick === "LONG" || sidePick === "SHORT";
  const side = picked ? sidePick : h.call === "UP" ? "LONG" : "SHORT";
  const costPct = COST.taker + SLIP;
  const lev = h.lev || 10;
  const pct = h.pct;
  const stopPct = h.stopPct !== undefined ? h.stopPct : suggestSl(pct);
  const up = side === "LONG";
  const t = { coin: h.name, side, goal: h.goal, lev, N: h.N || STAKE * lev,
    w: h.w, score: h.score, pct, stopPct, costPct, entry: h.px, openT: now,
    target: h.px * (up ? 1 + pct / 100 : 1 - pct / 100),
    stop: h.px * (up ? 1 - stopPct / 100 : 1 + stopPct / 100),
    why: picked ? `you picked ${side}` : `${callWord(h.call)} call at ${h.score}%` };
  PORT.open.push(t);
  portSave();
  if (LIVE.on) liveOpen(t);          // a real market order, when Live is on
  return true;
}
// A Buy/Sell click on a goal-scout row. Opens the trade and tells you what will close it.
// A click on the other side needs that side's own reach check, so read fresh candles.
async function portPick(name, side, now = Date.now()) {
  let h = SCOUT.get(name);
  if (!h) return { ok: false, msg: `${name} is not in the goal scout list now.` };
  if (PORT.open.some(t => t.coin === name)) return { ok: false, msg: `${name} already has an open trade.` };
  if (portSlotCount() >= PORT_MAX)
    return { ok: false, msg: `A trade is already open (${PORT.open.filter(t => !t.own && !(t.real && t.real.adopted))[0]?.coin || PORT.open[0]?.coin}). It closes at target or stop first.` };
  const want = side === "LONG" || side === "SHORT" ? side : h.side;
  if (want && h.side && want !== h.side) {
    try {
      const k = await candles(name, 45);
      const fit = h.move ? moveFit(name, k, maxLevOf(name), want)
        : goalFit(name, k, h.goal, maxLevOf(name), want);
      if (!fit) return { ok: false, msg: `No ${want} setup on ${name} now: the normal move does not reach the target.` };
      h = { ...h, ...fit };
    } catch (e) { return { ok: false, msg: `Could not read ${name}: ${e.message}` }; }
  }
  if (!portOpen(h, now, side)) return { ok: false, msg: `Could not open ${name}.` };
  const t = PORT.open[PORT.open.length - 1];
  const msg = `${LIVE.on ? "Real order sent to the signer" : "Paper trade"}: ${t.side} ${t.coin} ` +
    `at ${pxS(t.entry)}, goal $${t.goal.toFixed(2)} at ${t.lev}X, target ${pxS(t.target)} ` +
    `(${t.pct.toFixed(2)}%), stop ${pxS(t.stop)}. It closes itself at target or stop.`;
  scoutMsg(msg);
  portShow();
  return { ok: true, msg, trade: t };
}
// Close one paper trade at a price. Net is the move minus the round-trip cost, in
// dollars at the size the trade opened with. A loss never goes past the margin.
// The real position is closed before this runs, so the record never gets ahead of the
// exchange.
function portClose(t, px, why, now = Date.now()) {
  const move = (px / t.entry - 1) * 100 * (t.side === "LONG" ? 1 : -1);
  const N = t.real ? t.real.notional : (t.N || STAKE * (t.lev || 10));
  const cost = t.costPct !== undefined ? t.costPct : (t.real ? COST.taker : PLAN);
  const floor = t.real ? -N / (t.real.lev || 1) : -STAKE;   // a loss stops at the margin
  const net = Math.max(floor, (move - cost) / 100 * N);
  // Real dollars and paper dollars go in different lines, so the account value can still
  // be compared with the real line alone.
  ledgerAdd(t.real ? "real" : "portfolio", net);
  PORT.open = PORT.open.filter(x => x !== t);
  PORT.done.unshift({ coin: t.coin, side: t.side, entry: t.entry, exit: px, why, closeT: now, net, move,
    real: t.real ? t.real.notional : null });
  PORT.done.length = Math.min(PORT.done.length, PORT_DONE_MAX);
  portSave();
  return `Closed ${t.coin} ${t.side} at ${px}: ${money(net)}`;
}
// A trade leaves the open list only after its real close succeeds. A failed close keeps
// the trade open and retries on the next tick.
const CLOSING = new Set();
async function portExit(t, px, why, now) {
  if (CLOSING.has(t.coin)) return;
  CLOSING.add(t.coin);
  try {
    if (t.real && !t.realClosed) {
      liveSkipSet(t.coin);
      await liveClose(t);
      if (!t.realClosed) return;           // stays open, retries next tick
    }
    if (PORT.open.includes(t)) portClose(t, px, why, now);
  } finally { CLOSING.delete(t.coin); }
}
// Check the open trades against fresh 1-minute candles. Stop before target: one candle
// can touch both prices, and the worse price is the safe assumption for paper.
async function portTick() {
  const now = Date.now();
  for (const t of PORT.open.slice()) {
    try {
      const k = await candles(t.coin, Math.max(30, Math.ceil((now - t.openT) / M) + 3));
      const w = k.filter(b => b.t >= t.openT);   // no prices from before entry
      const px = +k[k.length - 1].c;
      const hi = Math.max(px, ...w.map(b => +b.h));
      const lo = Math.min(px, ...w.map(b => +b.l));
      t.now = px;
      t.moved = (px / t.entry - 1) * 100 * (t.side === "LONG" ? 1 : -1);

      if (t.own) continue;                       // must come before the guard
      if (!(px > 0 && t.target > 0 && t.stop > 0)) {
        pauseLive("missing price, target or stop on " + t.coin);
        continue;
      }
      const up = t.side === "LONG";
      if (up ? lo <= t.stop : hi >= t.stop) await portExit(t, t.stop, "stop loss", now);
      else if (up ? hi >= t.target : lo <= t.target) await portExit(t, t.target, "goal reached", now);
      else if (now - t.openT > t.w * M) await portExit(t, px, "window over, closed at market", now);
    } catch (e) { liveMsg(`Check failed on ${t.coin}: ${e.message}`); }
  }
  // As soon as a slot frees, open the next called market from the last scout instead of
  // waiting for the next scan.
  if (!AUTO_TRADE_PAUSED && !scanning && portSlotCount() < PORT_MAX) {
    if (SCOUT.size === 0) { scan(); }
    else {
      const picks = Array.from(SCOUT.values()).slice()
        .sort((a, b) => (b.score || 0) - (a.score || 0) || (b.reach || 0) - (a.reach || 0));
      for (const h of picks) {
        if (portSlotCount() >= PORT_MAX) break;
        if (portOpen(h)) break;   // one open per tick, so orders stay single
      }
    }
  }
  // Drop paper trades whose real order failed, so they do not block slots.
  if (LIVE.on) {
    const before = PORT.open.length;
    PORT.open = PORT.open.filter(t => !(t.realErr && !t.real));
    if (PORT.open.length !== before) portSave();
  }
  if (LIVE.on) await liveSync();     // the real positions must match these open trades
  portShow();
}
function portShow() {
  if (typeof document === "undefined") return;
  const open = document.getElementById("portopen"), done = document.getElementById("portdone");
  const st = document.getElementById("portstate"), sl = document.getElementById("portslots");
  if (!open || !done) return;
  open.innerHTML = PORT.open.map(t =>
    `<tr><td>${t.coin}${t.real ? " <span class=\"hint\">real</span>" : ""}</td><td>${t.side}</td>` +
    `<td>${new Date(t.openT).toLocaleTimeString()}</td>` +
    `<td>${pxS(t.entry)}</td><td>${t.now ? pxS(t.now) : "…"}</td>` +
    `<td>${t.goal ? "$" + t.goal.toFixed(2) : "-"}</td>` +
    `<td>${(t.own || (t.real && t.real.adopted)) ? "you exit" : (t.target > 0 ? pxS(t.target) : "-")}</td>` +
    `<td>${(t.own || (t.real && t.real.adopted)) ? "-" : (t.stop > 0 ? pxS(t.stop) : "-")}</td>` +
    `<td>${t.moved === undefined || Math.abs(t.moved) < 0.005 ? "0.00%" : sgn(t.moved)}</td>` +
    `<td>${((t.own || (t.real && t.real.adopted)) ? `<button class="goalbtn" data-closecoin="${t.coin}">Close</button>` : "")}</td></tr>`).join("") ||
    `<tr><td colspan="10">No open trade. It opens one when a market from the goal scout pays.</td></tr>`;
  open.onclick = e => {        // one listener, set again on every draw
    const b = e.target.closest("button[data-closecoin]");
    if (b) closeOwn(b.dataset.closecoin);
  };
  done.innerHTML = PORT.done.map(d =>
    `<tr><td>${new Date(d.closeT).toLocaleTimeString()}</td>` +
    `<td>${d.coin}${d.real ? " <span class=\"hint\">real</span>" : ""}</td><td>${d.side}</td>` +
    `<td>${pxS(d.entry)}</td><td>${pxS(d.exit)}</td><td>${d.why}</td>` +
    `<td class="${d.net >= 0 ? "yes" : "no"}">${money(d.net)}</td></tr>`).join("") ||
    `<tr><td colspan="7">No closed trade yet.</td></tr>`;
  const sum = PORT.done.reduce((a, d) => a + d.net, 0);
  if (st) st.textContent = `(${portSlotCount()} of ${PORT_MAX} slots used, ` +
    `${PORT.open.length} open, ${PORT.done.length} closed, ${money(sum)} net)`;
  if (sl) sl.textContent = PORT_MAX > 1
    ? `${PORT_MAX} trades can run at the same time.`
    : "One trade at a time. Set PORT_MAX to 4 in board.js for one trade plus three extra.";
  // Real trades (followed): only the ones the signer really moved.
  const ro = document.getElementById("realopen"), rd = document.getElementById("realdone"), rs = document.getElementById("realstate");
  if (ro) ro.innerHTML = PORT.open.filter(t => t.real).map(t =>
    `<tr><td>${t.coin}</td><td>${t.side}</td><td>${new Date(t.openT).toLocaleTimeString()}</td>` +
    `<td>${pxS(t.entry)}</td><td>${t.now ? pxS(t.now) : "…"}</td>` +
    `<td>${t.goal ? "$" + t.goal.toFixed(2) : "-"}</td><td>${t.target > 0 ? pxS(t.target) : "-"}</td>` +
    `<td>${t.stop > 0 ? pxS(t.stop) + (t.stopSet ? " ✓" : " (pending)") : "-"}</td>` +
    `<td>${t.moved === undefined || Math.abs(t.moved) < 0.005 ? "0.00%" : sgn(t.moved)}</td>` +
    `<td class="${(t.moved||0) >= 0 ? "yes" : "no"}">${t.real ? money((t.moved||0)/100*t.real.notional) : "-"}</td></tr>`).join("") ||
    `<tr><td colspan="10">No real trade open. Turn Live on and a market will open one.</td></tr>`;
  if (rd) rd.innerHTML = PORT.done.filter(d => d.real).map(d =>
    `<tr><td>${new Date(d.closeT).toLocaleTimeString()}</td><td>${d.coin}</td><td>${d.side}</td>` +
    `<td>${pxS(d.entry)}</td><td>${pxS(d.exit)}</td><td>${d.why}</td>` +
    `<td class="${d.net >= 0 ? "yes" : "no"}">${money(d.net)}</td></tr>`).join("") ||
    `<tr><td colspan="7">No real trade closed yet.</td></tr>`;
  if (rs) {
    const openR = PORT.open.filter(t => t.real).length;
    const netR = PORT.done.filter(d => d.real).reduce((a, d) => a + d.net, 0);
    rs.textContent = `(${openR} open, ${PORT.done.filter(d => d.real).length} closed, ${money(netR)} net)`;
  }
}

// THE PLAN: set the size first (MY_LEV_CAP, MAX_NOTIONAL), then check if the goal is
// reachable now. Each window asks sizeTrade with the trade's own side and the market's
// leverage limit. The model picks the window with the biggest normal move that passes.
// If no window pays the goal inside our caps, the plan says so and no trade opens.
function plan(state, goalPick, k = CH, side, maxLev) {
  const sd = planSide(state, side, k);
  const ml = maxLev || maxLevOf(COIN);
  const goal = goalPick !== undefined ? goalPick : planGoal(state, k, sd, ml);
  const cap = Math.min(ml, MY_LEV_CAP);
  const rows = WINDOWS.map(w => Object.assign({ w, side: sd },
    sizeTrade(goal, sd, w, k, ml)));
  const fit = rows.filter(r => r.ok).sort((a, b) => b.reach - a.reach || a.w - b.w)[0];
  if (fit) return { goal, side: sd, w: fit.w, reach: fit.reach, lev: fit.lev, N: fit.N,
    fit: true, rows, cap, pct: fit.pct, stopPct: fit.stopPct, loss: fit.loss,
    liqPct: 100 / fit.lev - 50 / ml };
  const best = rows.filter(r => r.reach !== null).sort((a, b) => b.reach - a.reach)[0]
    || rows[0];
  return { goal, side: sd, w: best.w, reach: best.reach, lev: best.lev, N: best.N,
    fit: false, rows, cap, pct: best.pct, stopPct: best.stopPct, loss: best.loss,
    liqPct: 100 / best.lev - 50 / ml };
}

// What the goal needs, and whether this market can give it now.
function goalLine(state) {
  const p = plan(state), auto = goalOf(state) === GOAL_AUTO;
  const head = auto ? "Goal auto"
    : `Goal $${p.goal.toFixed(2)} net above your $${STAKE.toFixed(2)} stake`;
  if (p.reach === null) return head + ": waiting for candles.";
  const why = p.pct > AUTO_MARGIN * p.reach
    ? `The best ${p.w}-minute window moves ${p.reach.toFixed(2)}%, but the goal needs ` +
      `${p.pct.toFixed(2)}%.`
    : p.stopPct > 0.5 * p.liqPct
      ? `The ${p.stopPct.toFixed(2)}% stop is past half the liquidation distance at ${p.lev}X.`
      : `A ${p.stopPct.toFixed(2)}% stop costs ${money(-p.loss)}, more than half your ` +
        `$${STAKE.toFixed(2)} stake.`;
  if (!p.fit) return head + (auto ? ": no goal works now. "
    : `: $${p.goal.toFixed(2)} is not reachable now. `) +
    why + " The board waits for a bigger move.";
  return (auto ? `Goal auto: the biggest goal that works now is $${p.goal.toFixed(2)}` : head) +
    `: reachable now in a ${p.w}-minute window. At ${p.lev}X the size is $${p.N.toFixed(2)}, ` +
    `so a ${p.pct.toFixed(2)}% ${p.side} move pays it; the stop is ${p.stopPct.toFixed(2)}% ` +
    `and risks ${money(-p.loss)}.`;
}

// Which window the model picks, and why.
function windowPick(state) {
  const p = plan(state);
  const list = p.rows.map(r => `${r.w} min ${r.reach === null ? "?" : r.reach.toFixed(2) + "%"}`).join(", ");
  return `Normal ${p.side} move by window: ${list}. ` + (p.fit
    ? `The model picks ${p.w} minutes, the window with the biggest move that reaches the ` +
      `goal at ${p.lev}X with $${p.N.toFixed(2)} size.`
    : `No window pays ${goalOf(state) === GOAL_AUTO ? "any goal" : `a $${p.goal.toFixed(2)} goal`} ` +
      `inside the ${p.lev}X leverage cap and the $${STAKE.toFixed(2)} stake risk limit now, ` +
      "so the board waits.");
}

// ONE RULE for take profit: the move that turns the planned size into your dollar goal.
function takeProfit(state, side) {
  const p = plan(state, undefined, CH, side);
  return { pct: p.pct, stopPct: p.stopPct, lev: p.lev, N: p.N, win: p.w, goal: p.goal,
    reach: p.reach, fit: p.fit, cap: p.cap, side: p.side, loss: p.loss, liqPct: p.liqPct };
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
  // The scalper ledger takes the net of this close, in dollars, capped at the stake.
  ledgerAdd("scalper", Math.max(-STAKE, dollars(pnlPct - PLAN, pos.lev || 10)));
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
  const dir = side === "BUY" ? "LONG" : "SHORT";
  const tp = takeProfit(state, dir), sl = stopLoss(state);
  state.pos = { side: dir, px, t, signal: sig, lateSec, why,
    lev: tp.lev, N: tp.N, tp: tp.pct, sl: sl.pct,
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
  const dir = q.call === "UP" ? "LONG" : "SHORT";
  const tp = takeProfit(state, dir);
  if (!tp.fit)
    return `No trade: a $${tp.goal.toFixed(2)} goal needs a ${tp.pct.toFixed(2)}% move ` +
      `in ${tp.win} minutes at ${tp.lev}X with $${tp.N.toFixed(2)} size, and the normal ` +
      `${dir} move is ${tp.reach === null ? "?" : tp.reach.toFixed(2) + "%"} ` +
      `(stop ${tp.stopPct.toFixed(2)}% risks ${money(-tp.loss)}). ` +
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
// The record-only scalper ledger uses the maker cost. The portfolio plan uses the taker
// cost plus SLIP (0.13 + 0.02 = 0.15%), because entry and close are market orders.
const PLAN = COST.maker;
// The help text under Your fills is built from the same cases, never typed by hand.
function costHelp() {
  if (typeof document === "undefined") return;
  const el = document.getElementById("costhelp");
  if (!el) return;
  el.textContent = "Raw is the price move. Net is that move minus the round-trip cost, " +
    `in ${CASES.length} cases: ` +
    CASES.map(c => `${roundTrip(c).toFixed(2)}% (${sides(c)})`).join(", ") +
    `The dollars after each net use the $${STAKE.toFixed(2)} stake and the leverage of that trade.`;
}
const sgn = x => `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`;
// Dollars: the $2 stake times the leverage is the position, so a move of pct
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

// ---------- MARKET MAKER (paper) ----------
// A maker does not guess the direction. It rests a buy order a little under the mid and
// a sell order a little over it, and earns the gap when both fill. The catch: a fill
// usually means the price is moving, so making only pays when the market is calm, the
// book is even, and the gap is wider than the fee. This board reads the live book and
// the last trades, then acts as if those quotes rested. It sends no order.
const MM_POLL = 3000;          // read the book and the trades every 3 seconds
const MM_D = 1.0;              // quote distance = MM_D x the 1-minute move
const MM_MIN_D = 0.03;         // nearest quote: 2 x 0.03% is the least that beats the 0.03% cost
const MM_ADVERSE = 0.5;        // assumption: after a fill the price runs half the distance against you
const MM_HOLD = 5 * M;         // close at market when the exit quote is not filled in 5 minutes
const MM_MAX_LEAN = 0.8;       // the book must not lean more than this to one side (9 to 1)
const MM_STRONG = 70;          // a model call this strong means the price is running one way
const MAKER = CASES[0], TAKER = CASES[1];
const mmMoney = n => `${n >= 0 ? "+$" : "-$"}${Math.abs(n).toFixed(3)}`;
const pxS = x => String(+Number(x).toFixed(6));
let MM = mmFresh();

function mmFresh() {
  return { coin: null, on: false, book: null, plan: null, quotes: null, inv: null,
    seen: [], trips: [], open: [] };
}
function mmLoad(coin) {
  let raw = null;
  try {
    const t = typeof localStorage !== "undefined" && localStorage.getItem("mm:" + coin);
    raw = t ? JSON.parse(t) : null;
  } catch {}
  const mk = raw && raw.coin === coin ? { ...raw } : mmFresh();
  mk.coin = coin; mk.book = null; mk.plan = null; mk.seen = []; mk.open = [];
  mk.trips = mk.trips || [];
  // A reload cancels every resting paper quote, and with it any open inventory.
  mk.on = false; mk.quotes = null; mk.inv = null;
  return mk;
}
function mmSave() {
  try { localStorage.setItem("mm:" + MM.coin, JSON.stringify(MM)); } catch {}
}

// The live order book: the five nearest prices on each side.
async function book(coin) {
  const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "l2Book", coin }) });
  if (!res.ok) throw new Error("book HTTP " + res.status);
  return res.json();
}
async function recentTrades(coin) {
  const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "recentTrades", coin }) });
  if (!res.ok) throw new Error("trades HTTP " + res.status);
  return res.json();
}

// Best prices and how evenly the money sits on the two sides.
function mmBook(b) {
  if (!b || !b.levels || !b.levels[0] || !b.levels[1]) return null;
  const side = a => (a || []).map(l => ({ px: +l.px, sz: +l.sz }));
  const bids = side(b.levels[0]), asks = side(b.levels[1]);
  if (!bids.length || !asks.length) return null;
  const bid = bids[0].px, ask = asks[0].px, mid = (bid + ask) / 2;
  const val = a => a.slice(0, 5).reduce((s, l) => s + l.px * l.sz, 0);
  const dB = val(bids), dA = val(asks);
  return { bid, ask, mid, spread: (ask - bid) / mid * 100, dB, dA,
    imb: (dB - dA) / (dB + dA || 1) };
}
// How much the price moves in one minute now, and how much it moved before.
function mmVol(k) {
  if (!k || k.length < 31) return null;
  const r = [];
  for (let i = k.length - 30; i < k.length; i++) r.push(Math.log(+k[i].c / +k[i - 1].c) * 100);
  const sd = a => Math.sqrt(mean(a.map(x => x * x)));
  return { now: sd(r.slice(-10)), before: sd(r.slice(0, 20)), v: sd(r) };
}

// Should you make a market now? Every rule must pass, and each one says why.
function mmPlan(bs, vol, call) {
  const rules = [];
  const v = vol ? vol.v : 0.05;
  const d = Math.max(MM_MIN_D, MM_D * v);           // percent from the mid, each side
  const capture = 2 * d;                            // what both fills earn
  const adverse = MM_ADVERSE * d;                   // the assumed run against you
  const edge = capture - roundTrip(MAKER) - adverse;
  if (bs) {
    const tight = bs.spread <= Math.max(0.01, v);
    rules.push({ ok: tight, text: `book spread ${bs.spread.toFixed(4)}%` +
      (tight ? " is tight against the normal move" : " is wide against the normal move, so a fill would be a bad fill") });
    const even = Math.abs(bs.imb) <= MM_MAX_LEAN;
    const big = Math.max(bs.dB, bs.dA), small = Math.min(bs.dB, bs.dA) || 1;
    rules.push({ ok: even, text: `the money in the book sits ${(big / small).toFixed(1)} to 1 on ` +
      `the ${bs.dB >= bs.dA ? "bid" : "ask"} side` +
      (even ? "" : ", too one-sided: buyers or sellers are in a hurry") });
  } else rules.push({ ok: false, text: "no order book yet" });
  const calm = !vol || vol.now <= 1.5 * vol.before;
  rules.push({ ok: calm, text: vol ? `1-minute move ${vol.now.toFixed(3)}% now against ` +
    `${vol.before.toFixed(3)}% before` + (calm ? "" : ", the market is speeding up") : "no candles yet (press Start)" });
  const strong = !!(call && call.call && call.score >= MM_STRONG);
  rules.push({ ok: !strong, text: !call ? "the model has no read yet (press Start)"
    : strong ? `the model sees a strong ${callWord(call.call)} run (${call.score}%), so one side of your book would be picked off`
      : call.call ? `the model leans ${callWord(call.call)} (${call.score}%), not strong enough to matter`
        : `the model has no call (score ${call.score}%), so the price is not running one way` });
  rules.push({ ok: edge > 0, text: `quote ${d.toFixed(3)}% from the mid on each side: ` +
    `${capture.toFixed(3)}% capture, ${roundTrip(MAKER).toFixed(2)}% maker cost and an ` +
    `assumed ${adverse.toFixed(3)}% run against you, so ${edge.toFixed(3)}% per round trip` });
  return { d, capture, adverse, edge, rules, good: rules.every(r => r.ok),
    bid: bs ? bs.mid * (1 - d / 100) : null, ask: bs ? bs.mid * (1 + d / 100) : null };
}

// Act as if the quotes rested: a trade that prints through your price fills you.
// While you hold inventory the exit quote rests 2d away; if it does not fill in
// MM_HOLD, or the price runs 3d against you, you close at the market and pay the taker cost.
function mmStep(mk, bs, trs, p, now) {
  const out = [];
  if (!bs) return out;
  const d = p.d, fee = MAKER.fee;
  if (!p.good && !mk.inv) {
    if (mk.quotes) { mk.quotes = null; out.push("Quotes pulled: the market is not calm enough to make it."); }
    return out;
  }
  const sells = trs.filter(t => t.side === "A"), buys = trs.filter(t => t.side === "B");
  if (!mk.inv) {
    // A maker keeps its quote. Move it only after a fill, when the price has run 3d away,
    // or when it is older than 5 minutes.
    const far = mk.quotes && Math.abs(mk.quotes.bid / bs.mid - 1) * 100 > 3 * d;
    if (!mk.quotes || far || now - mk.quotes.t > MM_HOLD)
      mk.quotes = { bid: bs.mid * (1 - d / 100), ask: bs.mid * (1 + d / 100), t: now };
    const q = mk.quotes;
    const hit = sells.find(t => t.px <= q.bid) || buys.find(t => t.px >= q.ask);
    if (hit) {
      const long = hit.px < q.bid, px = long ? q.bid : q.ask;
      mk.inv = { side: long ? "LONG" : "SHORT", px, t: now };
      const away = 2 * d / 100 * px;
      mk.quotes = { bid: long ? null : px - away, ask: long ? px + away : null, t: now };
      out.push(`Filled ${mk.inv.side} at ${pxS(px)} (maker fee ${fee}%). ` +
        `The exit quote rests at ${pxS(long ? px + away : px - away)}.`);
    }
  } else {
    const inv = mk.inv, q = mk.quotes;
    const exit = inv.side === "LONG" ? buys.find(t => t.px >= q.ask) : sells.find(t => t.px <= q.bid);
    const move = (inv.side === "LONG" ? bs.mid / inv.px - 1 : 1 - bs.mid / inv.px) * 100;
    const late = now - inv.t > MM_HOLD, away = move < -3 * d;
    if (exit || late || away) {
      const px = exit ? (inv.side === "LONG" ? q.ask : q.bid)
        : (inv.side === "LONG" ? bs.bid : bs.ask);
      const gross = (inv.side === "LONG" ? px / inv.px - 1 : 1 - px / inv.px) * 100;
      const cost = exit ? roundTrip(MAKER) : fee + TAKER.fee + TAKER.slip;
      const net = gross - cost;
      const how = exit ? "exit quote filled" : late ? "closed at market after 5 minutes"
        : "closed at market: the price ran away";
      mk.trips.unshift({ t: now, side: inv.side, pxIn: inv.px, pxOut: px, gross, cost, net,
        dollars: STAKE * net / 100, how, sec: Math.round((now - inv.t) / 1000) });
      mk.trips.length = Math.min(mk.trips.length, 50);
      ledgerAdd("maker", STAKE * net / 100);
      mk.inv = null;
      mk.quotes = { bid: bs.mid * (1 - d / 100), ask: bs.mid * (1 + d / 100), t: now };
      out.push(`${how}: ${inv.side} ${pxS(inv.px)} to ${pxS(px)}, ${sgn(net)} after cost ` +
        `(${mmMoney(STAKE * net / 100)}).`);
    }
  }
  return out;
}

// Read the book, decide, and (when the maker is on) step the paper quotes.
async function mmTick() {
  if (!MM.on) return;
  const me = run, coin = MM.coin || COIN;
  try {
    const [b, t] = await Promise.all([book(coin), recentTrades(coin)]);
    if (me !== run || !MM.on) return;
    const bs = mmBook(b), vol = mmVol(CH);
    const call = S ? callOf(S, CH) : null;
    const p = mmPlan(bs, vol, call);
    const news = (t || []).filter(x => !MM.seen.includes(x.tid))
      .map(x => ({ ...x, px: +x.px })).sort((x, y) => x.time - y.time);
    MM.seen = (t || []).map(x => x.tid).slice(0, 400);
    MM.book = bs; MM.plan = p;
    MM.open = mmStep(MM, bs, news, p, Date.now());
    mmSave(); mmShow();
  } catch (e) {
    const el = typeof document !== "undefined" && document.getElementById("mmstate");
    if (el && me === run) el.textContent = "(read failed: " + e.message + ")";
  }
  if (MM.on) setTimeout(mmTick, MM_POLL);
}

function mmShow() {
  if (typeof document === "undefined") return;
  const $ = id => document.getElementById(id);
  if (!$("mmstate")) return;
  const b = MM.book, p = MM.plan, vol = mmVol(CH), call = S ? callOf(S, CH) : null;
  const nm = typicalRun(CH, 5);
  $("mmstate").textContent = MM.on ? "(on, reads every 3 s)" : "(off)";
  $("mmon").textContent = MM.on ? "Maker off" : "Maker on";
  const row = (k, v) => `<tr><td>${k}</td><td>${v}</td></tr>`;
  $("mmreadtb").innerHTML = !b ? row("Book", "no book yet: press Start, then Maker on")
    : [row("Best bid / ask", `${pxS(b.bid)} / ${pxS(b.ask)}`),
      row("Book spread", `${b.spread.toFixed(4)}%`),
      row("Book lean", `${(Math.max(b.dB, b.dA) / (Math.min(b.dB, b.dA) || 1)).toFixed(1)} to 1 on the ${b.dB >= b.dA ? "bid" : "ask"} side`),
      row("1-minute move", vol ? `${vol.now.toFixed(3)}% now, ${vol.before.toFixed(3)}% before` : "waiting for candles"),
      row("Normal 5-minute move", nm === null ? "waiting for candles" : `${nm.toFixed(3)}%`),
      row("Model call", call ? `${callWord(call.call)} (${call.score}%)` : "no call yet"),
      row("Quote distance", p ? `${p.d.toFixed(3)}% each side` : "-"),
      row("Edge per round trip", p ? `${p.edge.toFixed(3)}% = ${mmMoney(STAKE * p.edge / 100)} on $${STAKE.toFixed(2)}` : "-")].join("");
  $("mmrules").innerHTML = !p ? "" : p.rules.map(r =>
    `<div class="${r.ok ? "yes" : "no"}">${r.ok ? "✔" : "✘"} ${r.text}</div>`).join("");
  $("mmnow").textContent = !p ? "Press Start, then Maker on, to read the market." : p.good
    ? `Make markets now: bid ${pxS(p.bid)} and ask ${pxS(p.ask)}.`
    : "Do not make markets now. " + ((p.rules.find(r => !r.ok) || {}).text || "");
  const q = MM.quotes;
  $("mmquotes").innerHTML = !q ? `<tr><td colspan="3">No quote rests.</td></tr>`
    : `<tr><td>${q.bid ? pxS(q.bid) : "-"}</td><td>${q.ask ? pxS(q.ask) : "-"}</td>` +
      `<td>${MM.inv ? `${MM.inv.side} from ${pxS(MM.inv.px)}` : "flat"}</td></tr>`;
  $("mmtrips").innerHTML = MM.trips.length ? MM.trips.slice(0, 12).map(t =>
    `<tr><td>${new Date(t.t).toLocaleTimeString()}</td><td>${t.side}</td>` +
    `<td>${pxS(t.pxIn)}</td><td>${pxS(t.pxOut)}</td>` +
    `<td>${sgn(t.net)} (${mmMoney(t.dollars)})</td>` +
    `<td>${t.how} (${t.sec}s)</td></tr>`).join("")
    : `<tr><td colspan="6">No round trip yet.</td></tr>`;
  const net = MM.trips.reduce((s, t) => s + t.dollars, 0);
  $("mmstat").textContent = `${MM.trips.length} round trips, net ${mmMoney(net)} on a ` +
    `$${STAKE.toFixed(2)} stake each. Paper only: the board sends no order.`;
  if ($("mmmsg")) $("mmmsg").textContent = MM.open.join(" ");
}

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
  const wm = tp.win, risk = tp.stopPct * tp.N / 100;
  $("tpshow").textContent = tp.fit
    ? `Goal $${tp.goal.toFixed(2)} net above your $${STAKE.toFixed(2)} stake: the model picks ` +
      `${wm} minutes at ${tp.lev}X with $${tp.N.toFixed(2)} size, so the target is a ` +
      `${tp.pct.toFixed(2)}% ${tp.side} price move. ` +
      `Stop loss ${p3(stop.pct)}% ` +
      (stop.auto ? `(${SL_RATIO === 1 ? "same as" : SL_RATIO + " times"} the target, the default)` : "(set by you)") +
      ` risks ${money(-risk)}.` +
      (risk > STAKE ? ` That is more than your $${STAKE.toFixed(2)} stake, so a real exchange ` +
        "would close the trade before the stop." : "")
    : `Goal $${tp.goal.toFixed(2)} net: not reachable now. At ${tp.lev}X the size is ` +
      `$${tp.N.toFixed(2)}: the target needs a ${tp.pct.toFixed(2)}% move in ${wm} minutes, ` +
      `the normal ${tp.side} move is ${tp.reach === null ? "?" : tp.reach.toFixed(2) + "%"}, ` +
      `and a ${tp.stopPct.toFixed(2)}% stop risks ${money(-risk)}. ` +
      `The board waits for a bigger move.`;
  const wp = $("windows");
  if (wp) wp.textContent = windowPick(S);   // which window can pay the most now
  const gl = $("goal");
  if (gl) {                                 // what the goal needs
    let line = goalLine(S);
    if (!tp.fit) {
      const mv = moveFit(COIN, CH, maxLevOf(COIN), tp.side);
      if (mv) line += ` Move scout: nearest reachable move is ${mv.pct.toFixed(2)}% in ` +
        `${mv.w} min for ${money(mv.goal)} net (goal auto-adjusted).`;
    }
    gl.textContent = line;
  }
  const slBtn = $("slauto");
  if (slBtn) {
    slBtn.textContent = stop.auto ? "Stop follows the target ✓" : "Match stop to target";
    slBtn.className = stop.auto ? "on" : "";
  }
  // The normal move for the picked window, and a warning when the target is far bigger than it.
  const reach = tp.reach, el = $("reach"), mv = reach === null ? null : reach.toFixed(2);
  if (reach === null) {
    el.className = "";
    el.textContent = `Normal ${wm}-minute ${tp.side} move: waiting for candles.`;
  } else if (tp.pct > reach) {
    el.className = "warn";
    el.textContent = `⚠ Normal ${wm}-minute ${tp.side} move for ${coin}: ${mv}%. The ` +
      `${tp.pct.toFixed(2)}% target is above it, so the board will not open a trade for it.`;
  } else if (tp.pct > AUTO_MARGIN * reach) {
    el.className = "warn";
    el.textContent = `⚠ Normal ${wm}-minute ${tp.side} move for ${coin}: ${mv}%. The ` +
      `${tp.pct.toFixed(2)}% target is higher than ${AUTO_MARGIN} of that move, so the board ` +
      "will not open a trade for it.";
  } else {
    el.className = "";
    el.textContent = `Normal ${wm}-minute ${tp.side} move for ${coin}: ${mv}%. The ` +
      `${tp.pct.toFixed(2)}% target is inside it, so the board will hunt for it.`;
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
  const stop = () => { run++; clearTimeout(timer); clearInterval(scanTimer); clearInterval(portTimer); };
  $("stop").onclick = () => { stop(); $("now").textContent = "Stopped."; };
  $("reset").onclick = () => { stop(); localStorage.removeItem("ml:" + coin()); $("now").textContent = "Forgotten."; $("stats").textContent = ""; $("log").innerHTML = ""; $("fills").innerHTML = ""; $("pos").textContent = ""; $("msg").textContent = ""; };
  const click = side => () => {
    if (!S) return $("now").textContent = "Press Start first.";
    save_(trade(S, side));        // trade() changes the state, save_ stores and redraws
  };
  $("buy").onclick = click("BUY");
  $("sell").onclick = click("SELL");
  // The wallet: one account, three ledgers. The board reads the account value only.
  const waddr = $("waddr"), wnet = $("wnet");
  waddr.value = WALLET.addr; wnet.value = WALLET.net;
  const walletSet = () => {
    const v = waddr.value.trim();
    WALLET.addr = /^0x[0-9a-f]{40}$/i.test(v) ? v : "";
    WALLET.net = wnet.value === "testnet" ? "testnet" : "mainnet";
    walletSave(); walletVal = null; walletErr = ""; walletRead();
    if (!WALLET.addr) $("wstat").textContent = v
      ? "(that is not an account address: 0x and 40 hex digits)" : "(no address yet)";
  };
  waddr.onchange = walletSet; wnet.onchange = walletSet;
  waddr.onkeydown = e => { if (e.key === "Enter") waddr.blur(); };   // Enter reads the account
  walletShow(); walletRead();
  setInterval(walletRead, 60000);        // the account value moves with the trades
  // Real orders: the switch, the token and the signer check. Off until you turn it on.
  const liveOn = $("liveon"), liveTok = $("livetok");
  if (liveOn) liveOn.onchange = () => {
    LIVE.on = liveOn.checked; liveSave(); liveShow();
    if (LIVE.on) liveCheck();
  };
  if (liveTok) {
    liveTok.onchange = () => { LIVE.tok = liveTok.value.trim(); liveSave(); liveCheck(); };
    liveTok.onkeydown = e => { if (e.key === "Enter") liveTok.blur(); };
    liveTok.value = LIVE.tok;
  }
  if ($("livecheck")) $("livecheck").onclick = liveCheck;
  if ($("livecloseall")) $("livecloseall").onclick = liveCloseAll;
  liveShow();
  if (LIVE.on) liveCheck();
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
    save_(`Stop loss follows the target: ${p3(S.cfg.sl)}% (${SL_RATIO === 1 ? "same as" : SL_RATIO + " times"} ` +
      `the ${takeProfit(S).pct.toFixed(2)}% target), so it moves when the target or the leverage changes.`);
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
        ? `${tp.win} minutes at ${tp.lev}X with $${tp.N.toFixed(2)} size, a ${tp.pct.toFixed(2)}% ` +
          `${tp.side} price move. Stop loss ${p3(stop.pct)}%.`
        : `not reachable now: the normal ${tp.side} move (${tp.reach === null ? "?" : tp.reach.toFixed(2) + "%"}) ` +
          `does not reach the ${tp.pct.toFixed(2)}% target at ${tp.lev}X. The board waits for a ` +
          "bigger move or a smaller goal."));
  }; });
  // The maker: reads the live book and the last trades, and steps the paper quotes.
  $("mmon").onclick = () => {
    if (!S) return $("now").textContent = "Press Start first.";
    if (MM.on) { MM.on = false; MM.quotes = null; mmSave(); mmShow(); return; }
    if (MM.coin !== COIN) MM = mmLoad(COIN);
    MM.on = true; MM.open = []; mmSave(); mmShow(); mmTick();
  };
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
      sel.onchange = () => { if (sel.value) { $("coin").value = sel.value; startCoin(); } };
    } catch (e) { $("goalscoute").textContent = "(market list failed: " + e.message + ")"; }
  };
  costHelp();
  portShow();          // saved trades show before Start
  fillPicker();

  // The scout: watches many markets in the background and lists the loudest signals
  // Click a market name in a scout table to track it.
  const linkCoins = tb => {
    if (!tb) return;
    tb.querySelectorAll("a[data-coin]").forEach(a => { a.onclick = e => {
      e.preventDefault(); $("coin").value = a.dataset.coin; startCoin(); }; });
  };
  const scan = async () => {
    if (scanning) return;
    scanning = true;
    $("goalscoute").textContent = "(scanning…)";
    try {
      const m = await markets();
      const list = byVolume(m.main, SCAN_MAIN).concat(byVolume(m.xyz, SCAN_XYZ))
        .filter(c => !SKIP_COINS.has(c.name));
      const rows = [], pays = [], moves = [], want = S ? goalOf(S) : GOAL_AUTO;
      for (let i = 0; i < list.length; i += 6) {
        if (i) await new Promise(r => setTimeout(r, 300));
        const part = await Promise.all(list.slice(i, i + 6).map(async c => {
          try {
            const k = await candles(c.name, 45);
            return { name: c.name, row: scanRow(c.name, k), k, maxLev: c.maxLev };
          } catch { return null; }
        }));
        part.forEach(x => {
          if (!x) return;
          if (x.row) rows.push(x.row);
          // A market goes in only if the model has a call AND that side pays the goal.
          const sig = callOf(S, x.k);
          if (!sig || !sig.call) return;
          const side = sig.call === "UP" ? "LONG" : "SHORT";
          const fit = marketGoal(x.name, x.k, want, x.maxLev, side);
          if (fit) pays.push({ ...fit, ...sig, px: +x.k[x.k.length - 1].c });
          else {
            // No market pays the pinned goal: the move scout takes the best move that is
            // reachable now and adjusts the goal to what that move pays after cost.
            const mv = moveFit(x.name, x.k, x.maxLev, side);
            if (mv) moves.push({ ...mv, ...sig, px: +x.k[x.k.length - 1].c });
          }
        });
      }
      rows.sort((a, b) => b.worth - a.worth);
      // Open trades for the first market in the goal scout call, always, in scan order.
      // Do not re-rank by score: the first market with a call is the default trade.
      // The portfolio takes the best market from the scout while a slot is free, then
      // checks its open trades with fresh prices.
      moves.sort((a, b) => b.reach - a.reach || a.w - b.w);
      // The trades come from the model's calls: the strongest call opens first, and the
      // weakest waits. Do not let one market own every slot: a coin that just closed
      // waits out its cooldown, and the next called market takes the slot.
      const picks = (pays.length ? pays : moves.slice(0, 20)).slice()
        .sort((a, b) => (b.score || 0) - (a.score || 0) || (b.reach || 0) - (a.reach || 0));
      if (!AUTO_TRADE_PAUSED)
        for (const h of picks)
          if (portSlotCount() >= PORT_MAX || portOpen(h)) break;
      await portTick();
      // The goal scout: the markets that pay the goal now, or the move scout's nearest
      // reachable moves when the pinned goal is not reachable.
      SCOUT = new Map(picks.map(h => [h.name, h]));
      scoutRender(picks);
      linkCoins(document.getElementById("goalscout"));
      portSave();
      const ge = $("goalscoute");
      if (ge) ge.textContent = `(${picks.length} of ${rows.length} markets, ` +
        (pays.length ? "" : "move scout, ") + `${new Date().toLocaleTimeString()})`;
      scoutShow();
    } catch (e) {
      $("goalscoute").textContent = "(scan failed: " + e.message + ")";
    } finally { scanning = false; }
  };

  async function startCoin() {
    stop(); const me = run, name = coin();
    COIN = name;
    try { localStorage.setItem("ml:lastcoin", name); } catch {}   // so the next session starts it by itself
    MM.on = false; MM = mmLoad(name);     // a new market starts with no resting quotes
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
    mmShow();
    clearInterval(scanTimer);
    scan();                                     // scout now, then every minute
    scanTimer = setInterval(scan, 60000);
    clearInterval(portTimer);
    portTimer = setInterval(portTick, 20000);   // check open trades twice a minute
    portShow();
    // Market maker always on: read the book for this market without a click.
    if (!S) return;
    if (MM.coin !== COIN) MM = mmLoad(COIN);
    if (!MM.on) { MM.on = true; MM.open = []; mmSave(); }
    mmShow(); mmTick();
  }
  // Keep it running: remember the last coin and start it when the page opens, so you do
  // not press Start on every session. Stop still stops it until the page is opened again.
  // The server's own browser (which holds the signer token) runs the bot. A browser on
  // the same machine (127.0.0.1) also runs it, so you see the scout, the market maker
  // and the paper trades without pressing Start. A remote visitor just follows the bot.
  const local = typeof location !== "undefined" && (location.hostname === "127.0.0.1" || location.hostname === "localhost");
  if (typeof window !== "undefined" && (window.__LIVE_TOKEN__ || local)) {
    try { const last = localStorage.getItem("ml:lastcoin"); if (last) $("coin").value = last; } catch {}
    // Recover open trades from the server only if this browser lost its state.
    try { const raw = JSON.parse(localStorage.getItem(PORT_KEY) || "{}");
      if (!raw || !Array.isArray(raw.open) || !raw.open.length) statePull(); } catch { statePull(); }
    startCoin();
  } else {
    statePull();
    setInterval(statePull, 5000);
  }
}
if (typeof module !== "undefined") module.exports = { fresh, pretrain, update, trade, auto,
  closePos, openPos, takeProfit, scanRow, byVolume, load, windowRun, measureRuns, RUN, COST, netAll,
  typicalRun, CASES, roundTrip, nameOf, costHelp, sides,
  suggestSl, SL_RATIO, AUTO_MARGIN, AUTO_COST_HEADROOM, WINDOWS, winMin, normalMove, windowPick,
  p3, stopLoss, goalLine, plan, planGoal, sizeTrade, planSide, goalFit, marketGoal, moveFit, callOf, callWord,
  goalOf, GOALS, GOAL_AUTO, MY_LEV_CAP, MAX_NOTIONAL, SLIP, PLAN, maxLevOf,
  mmFresh, mmLoad, mmBook, mmVol, mmPlan, mmStep, mmMoney,
  MM_POLL, MM_D, MM_MIN_D, MM_ADVERSE, MM_HOLD, MM_MAX_LEAN, MM_STRONG, MAKER, TAKER,
  PORT_MAX, portFresh, portLoad, portOpen, portPick, portClose, portExit, portShow, portTick,
  dropFalseCloses, portAll: () => PORT,
  scoutAll: () => SCOUT, scoutWalletLine,
  LIVE_KEY, LIVE_URL, liveFresh, liveLoad, liveSave, liveApi, liveCheck, liveShow,
  liveOpen, liveClose, liveCloseAll, liveSync, ensureStop, levelsAt, portAdopt, closeOwn,
  liveAll: () => LIVE,
  LED_START, LEDGERS, ledgerAdd, ledgerBal, ledgerLoad, ledgersFresh, walletLoad, walletShow,
  WALLET_NETS, walletAll: () => WALLET, ledgerAll: () => LEDGER };
