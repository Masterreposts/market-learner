"""Scout: follows the board model's goal-scout rows and trades them on paper.

The model runs in board.js. It publishes its picks to state.json through the signer:
    state["scout"] = [{name, goal, side, w, lev, N, pct, stopPct, loss, reach, call,
                       score, px}, ...]
    state["open"]  = the board's open trades
This agent has no signal of its own. It reads that state, skips ETH and coins the
board already holds, drops any pick whose net goal is under $0.05, then opens one
paper trade with exit_agent using the board's exact plan: size, leverage, target,
stop, window and cost (20 minutes longest). When no fixed goal is reachable, the
board's move scout adjusts the goal to the best reachable move and publishes that
row in the same list. Keep both files together. The exit agent reads candle highs
and lows after entry, like board.js.

Market knowledge (for the scout and the model):
- A trend is a series of higher highs and higher lows (up) or lower highs and lower
  lows (down). Trade with the trend; do not fight it.
- A perp (perpetual future) has no expiry. It tracks the spot price and uses funding
  to keep the two close. Leverage multiplies both gains and losses.
- Check before a trade: liquidity (volume), volatility (normal move), trend direction,
  support/resistance, funding, and the model's score/call.
- A goal is reachable only if the normal move of the window is big enough for the
  target at the leverage the stop-loss limit allows.
- Manage orders: stop loss first, then target, then window end. Never move a stop
  away from the entry; only tighten it.
- Use CoinGecko to filter out illiquid or flat coins before scouting.

Agent tasks:
- board.js: learn from recent prices, predict direction, publish scout picks.
- scout_agent.py: read picks, filter by CoinGecko, open paper trades via exit_agent.
- exit_agent.py: manage open trade, close at stop/target/window.
- signer.py: hold the key, send real orders within caps.
"""
import json, os, sys, time, urllib.error, urllib.request
import exit_agent as ex

HERE = os.path.dirname(os.path.abspath(__file__))
STATE_FILE = "/data/state.json" if os.path.isdir("/data") else os.path.join(HERE, "state.json")
STATE_URL = os.environ.get("BOARD_STATE_URL") or "http://127.0.0.1:8787/state"
URL = "https://api.hyperliquid.xyz/info"    # public market data, no key needed

# CoinGecko market filter: only scout liquid, moving coins.
CG_URL = "https://api.coingecko.com/api/v3/coins/markets"
CG_MIN_VOLUME = 1_000_000       # 24h USD volume
CG_MIN_CHANGE = 1.0            # 24h price change, percent
CG_TTL = 600                   # seconds between CoinGecko refreshes
CG_CACHE = {"ts": 0.0, "data": {}}

SKIP = {"ETH"}                  # the board model never trades this
MIN_GOAL = 0.05                 # smallest net goal in dollars; no trades for a few cents
COST_PCT = 0.15                 # board plan cost: taker 0.13 + slip 0.02
DAILY_LOSS = 1.0                # dollars; about three stopped trades at the board risk
COOLDOWN = 3600                 # seconds before the same coin is tried again
MAX_STATE_AGE = 180             # seconds; older state means the board is not running
SMART = "--smart" in sys.argv   # extra exit rules off by default, so exits match the board


def info(body, tries=3):
    for i in range(tries):
        req = urllib.request.Request(URL, json.dumps(body).encode(), {"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429 and i < tries - 1:
                time.sleep(1.5 * (i + 1))   # rate limit: wait, then try again
                continue
            raise


def candles(coin, minutes=60):
    """Finished 1-minute candles: (start_ms, high, low, close). Keep the ask small to
    avoid rate limits; 60 minutes is enough for a 20-minute trade, 600 for smart rules."""
    now = int(time.time() * 1000)
    k = info({"type": "candleSnapshot", "req": {"coin": coin, "interval": "1m",
              "startTime": now - minutes * 60000, "endTime": now}})
    return [(int(b["t"]), float(b["h"]), float(b["l"]), float(b["c"])) for b in k if b["T"] < now]


def board_state():
    """The last state the board published: its model picks and its open trades."""
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        req = urllib.request.Request(STATE_URL, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.load(r)


def state_age():
    """Seconds since the board last wrote its state file, or None when read over HTTP."""
    try:
        return max(0.0, time.time() - os.path.getmtime(STATE_FILE))
    except OSError:
        return None


def coingecko_index():
    """CoinGecko top markets by symbol. Cached for CG_TTL seconds.

    Returns a dict: symbol (upper) -> {volume, market_cap, change_24h, id}.
    Returns {} on any error, so scouting keeps working without CoinGecko.
    """
    now = time.time()
    if now - CG_CACHE["ts"] < CG_TTL and CG_CACHE["data"]:
        return CG_CACHE["data"]
    try:
        url = CG_URL + "?vs_currency=usd&order=market_cap_desc&per_page=250&page=1"
        req = urllib.request.Request(url, headers={"Accept": "application/json",
                                                  "User-Agent": "market-learner-scout/1"})
        with urllib.request.urlopen(req, timeout=10) as r:
            rows = json.load(r)
        data = {}
        for row in rows or []:
            sym = str(row.get("symbol") or "").upper()
            if not sym:
                continue
            data[sym] = {
                "id": row.get("id"),
                "volume": float(row.get("total_volume") or 0),
                "market_cap": float(row.get("market_cap") or 0),
                "change_24h": float(row.get("price_change_percentage_24h") or 0),
            }
        CG_CACHE["ts"] = now
        CG_CACHE["data"] = data
        return data
    except Exception:
        CG_CACHE["ts"] = now - CG_TTL + 60   # retry soon
        return CG_CACHE["data"]


def coingecko_ok(coin, cg):
    """True when CoinGecko has no data for this coin (stock perps) or it passes filters."""
    if not cg:
        return True
    # Stock/commodity perps on Hyperliquid use the xyz: prefix; CoinGecko does not list them.
    if ":" in coin:
        return True
    data = cg.get(coin.upper())
    if not data:
        return True    # unknown coin: do not block scouting
    if data["volume"] < CG_MIN_VOLUME:
        return False
    if abs(data["change_24h"]) < CG_MIN_CHANGE:
        return False
    return True


def picks(state, cg=None):
    """Valid model picks from the board state, best model score first.

    Old-format rows without side, N, pct or stopPct are skipped. Coins that the
    board already holds, and BTC/ETH, are skipped. CoinGecko filters illiquid or
    flat coins when data is available.
    """
    if cg is None:
        cg = coingecko_index()
    rows = state.get("scout") if isinstance(state, dict) else None
    open_coins = {t.get("coin") for t in (state.get("open") or []) if isinstance(t, dict)}
    out = []
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        coin = str(r.get("name") or "").strip()
        side = str(r.get("side") or "").upper()
        if not coin or coin in SKIP or coin in open_coins:
            continue
        if side not in ("LONG", "SHORT"):
            continue
        if str(r.get("call") or "").upper() not in ("UP", "DOWN"):
            continue
        try:
            goal = float(r["goal"]); w = float(r["w"]); lev = float(r["lev"])
            N = float(r["N"]); pct = float(r["pct"]); stopPct = float(r["stopPct"])
            score = float(r["score"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (goal > 0 and w > 0 and lev > 0 and N > 0 and pct > 0 and stopPct > 0):
            continue
        if goal < MIN_GOAL:
            continue
        if not coingecko_ok(coin, cg):
            continue
        out.append({**r, "coin": coin, "side": side, "goal": goal, "w": w, "lev": lev,
                    "N": N, "pct": pct, "stopPct": stopPct, "score": score})
    out.sort(key=lambda r: (r["score"], r.get("reach") or 0), reverse=True)
    return out


def journal_today(today=None):
    """Paper net of today's closed trades, in dollars."""
    today = today or time.strftime("%Y-%m-%d")
    total = 0.0
    try:
        with open(ex.JOURNAL, encoding="utf-8") as f:
            for line in f:
                try:
                    row = json.loads(line)
                except Exception:
                    continue
                if row.get("date") == today:
                    total += float(row.get("net") or 0)
    except OSError:
        pass
    return total


class PaperBroker:
    def price(self, coin):
        return float(info({"type": "allMids"})[coin])
    def market_open(self, coin, side):
        return self.price(coin) * (1.0002 if side == "LONG" else 0.9998)   # slippage
    def set_stop(self, t, price):
        print(f"  stop -> {price:.6g}")
    def close(self, t, at=None):
        if at is not None:      # candle touched our stop or target: fill at that price
            return at
        return self.price(t.coin) * (0.9998 if t.side == "LONG" else 1.0002)


def enter(pick, broker, now):
    fill = broker.market_open(pick["coin"], pick["side"])
    t = ex.open_trade(pick["coin"], pick["side"], fill, now,
                      notional=pick["N"], target_pct=pick["pct"], stop_pct=pick["stopPct"],
                      window_min=pick["w"], cost_pct=COST_PCT, goal=pick["goal"],
                      lev=pick["lev"], source="board")
    broker.set_stop(t, t.stop)
    print(f"OPEN {t.side} {t.coin} at {fill:.6g}: goal ${t.goal:.2f}, "
          f"target {t.target_pct:.2f}%, stop {t.stop_pct:.2f}%, {t.lev:g}x, "
          f"${t.notional:.2f}, {t.window_min:g} min "
          f"(model {pick.get('call')} {pick.get('score'):g}%)")
    return t


def run():
    broker, trade, last, lost = PaperBroker(), None, {}, {}
    while True:
        try:
            now, today = time.time(), time.strftime("%Y-%m-%d")
            if today not in lost:
                lost[today] = journal_today(today)
            if trade:
                mins = 600 if SMART else max(30, int(trade.window_min) + 5)
                bars = candles(trade.coin, mins)   # high/low after entry, same as board.js
                px = bars[-1][3] if bars else broker.price(trade.coin)
                action, why = ex.step(trade, broker, bars, smart=SMART, now=now, px=px)
                if action in ("CLOSE", "ALERT"):
                    print(action, trade.coin, why)
                if action == "CLOSE":
                    with open(ex.JOURNAL, encoding="utf-8") as f:
                        net = json.loads(f.readlines()[-1])["net"]
                    lost[today] = lost.get(today, 0) + net
                    last[trade.coin], trade = now, None
                time.sleep(5)
            elif lost.get(today, 0) <= -DAILY_LOSS:
                print(time.strftime("%H:%M"), "daily loss limit reached; waiting")
                time.sleep(300)
            else:
                age = state_age()
                if age is not None and age > MAX_STATE_AGE:
                    print(time.strftime("%H:%M"), f"board state is {age:.0f}s old; waiting")
                    time.sleep(20)
                    continue
                cg = coingecko_index()
                ps = [p for p in picks(board_state(), cg) if now - last.get(p["coin"], 0) >= COOLDOWN]
                if ps:
                    trade = enter(ps[0], broker, time.time())
                else:
                    print(time.strftime("%H:%M"), "the model has no new pick now")
                    time.sleep(20)
        except Exception as e:
            print("ERROR:", e)
            time.sleep(10)


def selftest():
    state = {
        "scout": [
            {"name": "BTC", "side": "LONG", "call": "UP", "score": 99, "goal": .25, "w": 5,
             "lev": 10, "N": 20, "pct": 1.4, "stopPct": 1.4, "reach": 3.0},
            {"name": "ZEC", "side": "SHORT", "call": "DOWN", "score": 70, "goal": .25, "w": 10,
             "lev": 10, "N": 20, "pct": 1.4, "stopPct": 1.4, "reach": 2.5},
            {"name": "SOL", "side": "LONG", "call": "UP", "score": 80, "goal": .5, "w": 20,
             "lev": 10, "N": 20, "pct": 2.65, "stopPct": 2.65, "reach": 4.0},
            {"name": "LOW", "side": "LONG", "call": "UP", "score": 75, "goal": .2, "w": 20,
             "lev": 10, "N": 20, "pct": 1.15, "stopPct": 1.15, "reach": 2.0},
            {"name": "TINY", "side": "LONG", "call": "UP", "score": 85, "goal": .05, "w": 5,
             "lev": 10, "N": 20, "pct": 0.4, "stopPct": 0.4, "reach": 1.0},
            {"name": "OPEN", "side": "LONG", "call": "UP", "score": 90, "goal": .25, "w": 5,
             "lev": 10, "N": 20, "pct": 1.4, "stopPct": 1.4, "reach": 3.0},
            {"name": "OLD", "side": "LONG", "call": "UP", "score": 95, "goal": .25, "w": 5,
             "lev": 10},
        ],
        "open": [{"coin": "OPEN"}],
    }
    ps = picks(state, cg={})
    assert [p["coin"] for p in ps] == ["BTC", "TINY", "SOL", "LOW", "ZEC"], ps
    assert picks({"scout": [], "open": []}, cg={}) == []

    class Fake(PaperBroker):
        def price(self, coin):
            return 100.0

    t = enter(next(p for p in ps if p["coin"] == "SOL"), Fake(), 0)
    assert t.lev == 10 and t.notional == 20 and abs(t.target_pct - 2.65) < 1e-9
    assert abs(t.stop - t.entry * (1 - 0.0265)) < 1e-9
    assert t.window_min == 20 and t.goal == 0.5
    assert ex.decide(t, 100 * 1.03, 60)[1] == "goal reached"
    # Candle wick closes the trade at the stop even if the last price is flat.
    bars = [(0, 100.0, 95.0, 100.0)]
    a, why, _, at = ex.decide(t, 100.0, 60, bars)
    assert a == "CLOSE" and why == "stop loss" and abs(at - t.stop) < 1e-9, (a, why, at)
    print("All checks passed")


if __name__ == "__main__":
    selftest() if "--test" in sys.argv else run()
