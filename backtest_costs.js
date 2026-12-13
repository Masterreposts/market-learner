// Fixed take profits 0.30% to 1.50% with fees and slippage, on BTC, ETH and xyz:TSLA.
// Same test as bt3.js: 48 h of 1-minute candles, model trained on the first 60%,
// take profit tested on the last half of the model's calls. Each trade ends at the
// take profit if it is reached inside 5 minutes, else at the 5-minute close.
// Costs: a fee and a slippage on BOTH sides (open and close), in percent per side.
const b = require("./board.js");
const M = 60000, RUN = 5 * M, API = "https://api.hyperliquid.xyz/info";

// The two cost cases have one home: board.js. The board shows the nets with them and
// this backtest tests the levels with them, so the two cannot drift apart.
// "project assumption" copies paper_scalper.py (FEE, SLIPPAGE); "Hyperliquid taker"
// is the base taker fee with a small slippage guess.
const CASES = b.CASES, rt = b.roundTrip;

async function candles(coin, hours, tries = 3) {
  const now = Date.now();
  for (let n = 1; ; n++) {
    try {
      const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "candleSnapshot",
          req: { coin, interval: "1m", startTime: now - hours * 3600 * 1000, endTime: now } }) });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return (await res.json()).filter(k => k.T < now);
    } catch (e) {
      if (n >= tries) throw new Error(coin + " candles: " + e.message);
      await new Promise(r => setTimeout(r, 2000 * n));
    }
  }
}

function row(all, q) {
  const side = q.call === "UP" ? "LONG" : "SHORT";
  const run = b.windowRun(all, q.t + M, side, q.price, q.t + RUN);
  const end = all.find(k => k.t === q.t + (RUN - M));
  if (run === null || !end) return null;
  return { run, close5: (+end.c / q.price - 1) * 100 * (side === "LONG" ? 1 : -1) };
}

const gross = (c, L) => c.run >= L ? L : c.close5;   // percent, before costs
const hit = (c, L) => c.run >= L;                     // did the take profit get reached?

async function testSet(coin, hours) {
  const all = await candles(coin, hours);
  const split = Math.floor(all.length * 0.6);
  const st = b.fresh();
  b.pretrain(st, all.slice(0, split));
  const made = [];
  let last = 0;
  for (let n = split + 1; n <= all.length; n++) {
    b.update(st, all.slice(0, n));
    const q = st.pending[st.pending.length - 1];
    if (q && q.t > last && q.call && q.price) { made.push(q); last = q.t; }
  }
  const calls = made.map(q => row(all, q)).filter(Boolean);
  const half = Math.floor(calls.length / 2);
  return { coin, test: calls.slice(half) };
}

const pad = (s, n) => String(s).padEnd(n);

(async () => {
  const coins = [];
  for (const coin of ["BTC", "ETH", "xyz:TSLA"]) coins.push(await testSet(coin, 48));
  console.log("calls tested: " + coins.map(c => c.coin + " " + c.test.length).join(", ") +
    "  (candles per coin tested with the same split as bt3.js)");

  const levels = [];
  for (let L = 0.30; L <= 1.50 + 1e-9; L += 0.10) levels.push(+L.toFixed(2));

  for (const c of CASES) {
    const cost = rt(c);
    console.log("\n" + b.nameOf(c));
    console.log("round-trip cost " + cost.toFixed(2) + "% per trade");
    console.log(pad("take profit", 12) + pad("BTC", 10) + pad("ETH", 10) + pad("TSLA", 10) +
      pad("mean", 10) + "take profit reached");
    const rows = levels.map(L => {
      const per = coins.map(k => {
        const s = k.test.reduce((a, t) => a + gross(t, L), 0) / k.test.length;
        return s - cost;                                  // percent per trade, after costs
      });
      const mean = per.reduce((a, x) => a + x, 0) / per.length;
      const reached = coins.map(k => 100 * k.test.filter(t => hit(t, L)).length / k.test.length);
      return { L, per, mean, reached: reached.reduce((a, x) => a + x, 0) / reached.length };
    });
    for (const r of rows) {
      console.log(pad(r.L.toFixed(2) + "%", 12) +
        r.per.map(x => pad((x >= 0 ? "+" : "") + x.toFixed(4) + "%", 10)).join("") +
        pad((r.mean >= 0 ? "+" : "") + r.mean.toFixed(4) + "%", 10) +
        r.reached.toFixed(0) + "%");
    }
    const ok = rows.filter(r => r.mean > 0);
    const best = rows.slice().sort((a, b2) => b2.mean - a.mean)[0];
    if (ok.length) console.log("levels that still make money on the mean: " +
      ok.map(r => r.L.toFixed(2) + "%").join(", "));
    else console.log("no level makes money on the mean");
    console.log("best level " + best.L.toFixed(2) + "% -> mean " +
      (best.mean >= 0 ? "+" : "") + best.mean.toFixed(4) + "% per trade");
  }
})().catch(e => console.log("failed:", e.message));
