"""Exit agent: manages a paper trade from the board model's plan.

It follows the same rule as board.js portTick: stop first, then goal, then the window end.
Stop and target are found from candle highs and lows after entry, not only the last price.
The target, stop, window, cost and size come from the board's pick. Extra smart rules
(trail, fade, stale) are off unless smart=True is passed.
"""
from dataclasses import dataclass
import json, os, statistics, time

HERE = os.path.dirname(os.path.abspath(__file__))
PROFILES = os.path.join(HERE, "profiles.json")
JOURNAL = os.path.join(HERE, "journal.jsonl")

# Defaults follow the board plan (board.js): taker 0.13% + slip 0.02% = 0.15% round trip.
# A pick normally overrides target, stop and window with its own values.
DEFAULT = dict(
    target=1.4, stop=1.4,      # price move, %
    max_min=20,                # time limit, minutes (the board window, 20 not 30)
    cost=0.15,                 # round-trip fees + slippage, %
    be_at=0.50,                # at 50% of target, stop moves to break-even
    trail_at=0.70,             # at 70% of target, start trailing
    trail_gap=0.35,            # trail distance, share of target
    fade_from=0.60,            # fade rule needs this much progress first
    giveback=0.30,             # share of the best profit given back
    min_cash=0.03,             # smallest net $ worth cashing out early
    lock_at=0.80,              # past target: keep at least this share of target
    run_gap=0.25,              # past target: trail distance, share of target
    stale_at=0.50,             # share of time used
    stale_progress=0.20,       # still below this share of target = stale
)


def profile(coin):
    extra = {}
    if os.path.exists(PROFILES):
        with open(PROFILES, encoding="utf-8") as f:
            extra = json.load(f).get(coin, {})
    return {**DEFAULT, **extra}


@dataclass
class Trade:
    coin: str
    side: str                # "LONG" or "SHORT"
    entry: float
    opened: float            # seconds
    notional: float = 20.0   # board plan size, dollars
    stop: float = 0.0
    best: float = 0.0        # best move seen, %
    target_pct: float = 0.0  # board plan target, % of entry; 0 = profile
    stop_pct: float = 0.0    # board plan stop, % of entry; 0 = profile
    window_min: float = 0.0  # board plan window, minutes; 0 = profile
    cost_pct: float = 0.0    # board plan round-trip cost, %; 0 = profile
    goal: float = 0.0        # board plan goal, dollars
    lev: float = 0.0         # board plan leverage
    source: str = "board"    # where the pick came from


def level(t, move):          # price at a given % move in the trade's favour
    return t.entry * (1 + (move if t.side == "LONG" else -move) / 100)


def move_of(t, px):
    return (px / t.entry - 1) * 100 * (1 if t.side == "LONG" else -1)


def plan_of(t):
    """The board plan of this trade: target, stop, cost (percent) and window (minutes)."""
    p = profile(t.coin)
    target = t.target_pct if t.target_pct > 0 else p["target"]
    # Stop follows the target unless the pick gives its own stop (SL_RATIO = 1).
    stop_pct = t.stop_pct if t.stop_pct > 0 else (t.target_pct if t.target_pct > 0 else p["stop"])
    cost = t.cost_pct if t.cost_pct > 0 else p["cost"]
    max_min = t.window_min if t.window_min > 0 else p["max_min"]
    return target, stop_pct, cost, max_min


def open_trade(coin, side, entry, now, *, notional=20.0, target_pct=0.0, stop_pct=0.0,
               window_min=0.0, cost_pct=0.0, goal=0.0, lev=0.0, source="board"):
    """Open a trade with the board's plan, or with the profile defaults if none is given.

    The stop follows the target: stop % = target % (SL_RATIO = 1). A pick may give its
    own stop, and then that value is used.
    """
    p = profile(coin)
    t = Trade(coin, side, entry, now, notional=notional or 20.0,
              target_pct=target_pct, stop_pct=stop_pct, window_min=window_min,
              cost_pct=cost_pct, goal=goal, lev=lev, source=source)
    want = stop_pct if stop_pct > 0 else (target_pct if target_pct > 0 else p["stop"])
    t.stop = level(t, -want)
    return t


def reach(candles, minutes, side):
    """Median best move (%) within `minutes`. candles: 1-minute (time, high, low, close)."""
    n = max(1, int(minutes))
    w = candles[-max(600, n * 4):]
    if len(w) < n + 30:
        return None         # not enough data: don't judge reachability
    runs = []
    for i in range(len(w) - n):
        c, later = w[i][3], w[i + 1:i + 1 + n]
        best = max(h for _, h, _, _ in later) / c - 1 if side == "LONG" else 1 - min(l for _, _, l, _ in later) / c
        runs.append(max(0, best) * 100)
    return statistics.median(runs)


def decide(t, px, now, candles=(), smart=False):
    """Returns (action, reason, stop_price, exit_at).

    Stop is checked before target, as in board.js portTick. Highs and lows of candles
after entry can trigger the stop or the target, not only the last price. `exit_at` is
the stop or target price when a candle touches it, else None for a market close.
    """
    if not (px and px > 0 and t.entry > 0 and t.stop > 0):
        return "ALERT", "bad price or stop", t.stop, None
    p = profile(t.coin)
    target, stop_pct, cost, max_min = plan_of(t)
    p["target"] = target
    long = t.side == "LONG"
    move = move_of(t, px)
    t.best = max(t.best, move)
    used = (now - t.opened) / 60 / max_min
    net = t.notional * (move - cost) / 100

    # Same as board.js portTick: candles from entry onward, plus the price now.
    since = t.opened * 1000
    bars = [b for b in (candles or ()) if b[0] >= since]
    hi = max([px] + [b[1] for b in bars])
    lo = min([px] + [b[2] for b in bars])
    target_px = level(t, target)
    stop_hit = (lo <= t.stop) if long else (hi >= t.stop)
    target_hit = (hi >= target_px) if long else (lo <= target_px)
    if stop_hit:
        why = "trailing stop" if (t.stop > t.entry) == long else "stop loss"
        return "CLOSE", why, t.stop, t.stop
    if target_hit:
        return "CLOSE", "goal reached", t.stop, target_px
    if used >= 1:
        return "CLOSE", "window over", t.stop, None
    if not smart:           # board rule: stop, goal, window only
        return "HOLD", "", t.stop, None

    progress, peak = move / target, t.best / target

    if peak >= 1:           # RUNNER: target was reached, momentum was alive
        closes = [b[3] for b in (candles or ())[-3:]]
        seeing = len(closes) == 3
        against = seeing and (closes[-1] - closes[0]) * (1 if long else -1) < 0
        if against:
            return "CLOSE", "momentum turned, banking it", t.stop, None
        floor = level(t, max(p["lock_at"] * target, t.best - p["run_gap"] * target))
        if (floor > t.stop) if long else (floor < t.stop):
            if (floor >= px) if long else (floor <= px):
                return "CLOSE", "pulled back from the run", t.stop, None
            return "MOVE_STOP", "letting it run", floor, None
        return "HOLD", "running", t.stop, None

    closes = [b[3] for b in (candles or ())[-3:]]
    seeing = len(closes) == 3
    against = seeing and (closes[-1] - closes[0]) * (1 if long else -1) < 0
    if peak >= p["fade_from"] and t.best - move >= p["giveback"] * t.best and against and net >= p["min_cash"]:
        return "CLOSE", "fading, cashing out", t.stop, None
    if used >= p["stale_at"]:
        r = reach(list(candles or ()), max_min * (1 - used), t.side)
        if r is not None and target - move > r and net >= p["min_cash"]:
            return "CLOSE", "target unlikely, cashing out", t.stop, None
        if progress < p["stale_progress"]:
            return "CLOSE", "stale", t.stop, None

    wanted = None
    if peak >= p["be_at"]:
        wanted = level(t, cost)
    if peak >= p["trail_at"]:
        wanted = level(t, max(cost, t.best - p["trail_gap"] * target))
    if wanted and ((wanted > t.stop) if long else (wanted < t.stop)):   # only ever tighten
        if (wanted >= px) if long else (wanted <= px):
            return "CLOSE", "price already through new stop", t.stop, None
        return "MOVE_STOP", "protect profit", wanted, None
    return "HOLD", "", t.stop, None


def step(t, broker, candles=(), smart=False, now=None, px=None):
    """Run every few seconds. broker needs price(coin), set_stop(trade, price), close(trade, at).
    Pass px from the latest candle close to save one price request, as board.js does."""
    now = now or time.time()
    px = px if px and px > 0 else broker.price(t.coin)
    action, why, stop, at = decide(t, px, now, candles, smart)
    if action == "MOVE_STOP":
        broker.set_stop(t, stop)    # must place the new stop before cancelling the old
        t.stop = stop               # recorded only if the line above did not fail
    elif action == "CLOSE":
        fill = broker.close(t, at)  # reduce-only; at is the stop/target price if a candle hit it
        target, stop_pct, cost, max_min = plan_of(t)
        net = t.notional * (move_of(t, fill) - cost) / 100
        row = dict(coin=t.coin, side=t.side, why=why, smart=smart,
                   minutes=round((now - t.opened) / 60, 2), entry=t.entry, exit=fill,
                   notional=t.notional, lev=t.lev, target_pct=round(target, 4),
                   stop_pct=round(stop_pct, 4), cost_pct=cost, goal=t.goal,
                   net=round(net, 4), date=time.strftime("%Y-%m-%d", time.localtime(now)),
                   source=t.source)
        with open(JOURNAL, "a", encoding="utf-8") as f:
            f.write(json.dumps(row) + "\n")
    return action, why


if __name__ == "__main__":
    M1 = 60 * 1000

    def check(label, prices, smart=False, minute=1, target=1.4, stop=1.4, window=20,
              wicks=None):
        t = open_trade("TEST", "LONG", 100, 0, notional=20, target_pct=target,
                       stop_pct=stop, window_min=window, cost_pct=0.15, goal=0.2, lev=10)
        for i, px in enumerate(prices):
            bars = [(j * M1, h, l, c) for j, (h, l, c) in enumerate(wicks or [])]
            a, why, sp, at = decide(t, px, (i + 1) * minute * 60, bars, smart)
            if a == "MOVE_STOP":
                t.stop = sp
            if a == "CLOSE":
                break
        print(f"{label:12} {a:10} {why:32} stop={t.stop:.2f} at={at}")
        return a, why, at

    assert check("loser", [98.5])[1] == "stop loss"
    assert check("target", [101.5])[1] == "goal reached"
    assert check("window", [100.05], minute=21)[1] == "window over"
    assert check("plain", [100.7], smart=False)[0] == "HOLD"
    assert check("protect", [100.75], smart=True)[0] == "MOVE_STOP"
    # Candle wick hits the stop while the last price is back near entry.
    a, why, at = check("wick stop", [100.0], wicks=[(100.0, 98.4, 100.0)])
    assert a == "CLOSE" and why == "stop loss" and abs(at - 98.6) < 1e-9, (a, why, at)
    # Candle wick hits the target while the last price is still lower.
    a, why, at = check("wick target", [100.2], wicks=[(101.5, 100.0, 100.2)])
    assert a == "CLOSE" and why == "goal reached" and abs(at - 101.4) < 1e-9, (a, why, at)
    # A candle that touches both stops out first.
    a, why, at = check("both", [100.0], wicks=[(101.5, 98.4, 100.0)])
    assert why == "stop loss", (a, why, at)
    # Stop follows the target when the pick gives a target but no stop.
    t = open_trade("TEST", "LONG", 100, 0, target_pct=2.0, stop_pct=0, lev=10, cost_pct=0.15)
    assert abs(t.stop - 98.0) < 1e-9, t.stop
    t = open_trade("TEST", "SHORT", 100, 0, target_pct=2.0, stop_pct=0, lev=10, cost_pct=0.15)
    assert abs(t.stop - 102.0) < 1e-9, t.stop
    # Candles before entry do not count.
    old = [(-2 * M1, 90.0, 90.0, 90.0)]
    t2 = open_trade("TEST", "LONG", 100, 0, target_pct=1.4, stop_pct=1.4, lev=10)
    assert decide(t2, 100.0, 30, old)[0] == "HOLD"
    print("All checks passed")
