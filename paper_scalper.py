"""Multi-coin PAPER trading scalper. No wallet, no keys, no real orders.
Run: python3 paper_scalper.py      Stop: Ctrl+C
Prices: Hyperliquid public mid prices (not DEX pool prices).
"""
import csv, json, os, time, urllib.request
from collections import deque
from datetime import datetime, timezone

COINS = ["HYPE", "BTC", "ETH", "SOL",
         "xyz:TSLA", "xyz:NVDA", "xyz:AAPL"]  # coins, and stock perps with the xyz: prefix
START_CASH = 100.0      # pretend dollars
TRADE_SIZE = 20.0       # pretend dollars per trade
POLL_SECONDS = 10
WINDOW = 30             # samples in the moving average (~5 minutes)
DIP = 0.008             # buy when price is 0.8% below the average
TAKE_PROFIT = 0.015     # sell after +1.5% price move
STOP_LOSS = 0.010       # sell after -1.0% price move
FEE = 0.003             # per side (assumed; check your exchange)
SLIPPAGE = 0.001        # per side (assumed)
DAILY_LOSS_LIMIT = 5.0  # no new buys after losing this much today
LOG = "paper_trades.csv"

def post(body):
    req = urllib.request.Request("https://api.hyperliquid.xyz/info",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)

def get_prices():
    """Mid price for each symbol in COINS.
    Coins come from the main dex, stock perps (xyz:TSLA) from the xyz dex.
    """
    want, out = set(COINS), {}
    for dex in (None, "xyz"):
        body = {"type": "metaAndAssetCtxs"}
        if dex:
            body["dex"] = dex
        try:
            meta, ctxs = post(body)
        except (OSError, ValueError) as e:
            print(f"Price source {dex or 'main'} failed:", e)
            continue
        for asset, ctx in zip(meta["universe"], ctxs):
            if asset["name"] in want:
                px = ctx.get("midPx") or ctx.get("markPx")
                if px:
                    out[asset["name"]] = float(px)
    return out

class Bot:
    def __init__(self):
        self.cash = START_CASH
        self.history = {c: deque(maxlen=WINDOW) for c in COINS}
        self.open = {}              # coin -> (quantity, entry price)
        self.day, self.day_pnl = None, 0.0

    def log(self, side, coin, price, pnl):
        new = not os.path.exists(LOG)
        with open(LOG, "a", newline="") as f:
            w = csv.writer(f)
            if new:
                w.writerow(["time_utc", "side", "coin", "price", "net_pnl", "cash"])
            now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            w.writerow([now, side, coin, price, round(pnl, 4), round(self.cash, 4)])
        print(f"{now} {side:4} {coin:5} @ {price}  pnl {pnl:+.4f}  cash {self.cash:.2f}")

    def step(self, prices):
        today = datetime.now(timezone.utc).date()
        if today != self.day:
            self.day, self.day_pnl = today, 0.0
        for coin, price in prices.items():
            past = self.history[coin]
            if coin in self.open:
                qty, entry = self.open[coin]
                move = price / entry - 1
                if move >= TAKE_PROFIT or move <= -STOP_LOSS:
                    proceeds = qty * price * (1 - SLIPPAGE) * (1 - FEE)
                    pnl = proceeds - TRADE_SIZE
                    self.cash += proceeds
                    self.day_pnl += pnl
                    del self.open[coin]
                    self.log("SELL", coin, price, pnl)
            elif (len(past) == WINDOW and self.cash >= TRADE_SIZE
                  and self.day_pnl > -DAILY_LOSS_LIMIT
                  and price <= sum(past) / WINDOW * (1 - DIP)):
                qty = TRADE_SIZE * (1 - FEE) / (price * (1 + SLIPPAGE))
                self.cash -= TRADE_SIZE
                self.open[coin] = (qty, price)
                self.log("BUY", coin, price, 0.0)
            past.append(price)

def main():
    bot = Bot()
    print(f"Paper trading {', '.join(COINS)}. First signals possible after "
          f"about {WINDOW * POLL_SECONDS // 60} minutes.")
    try:
        while True:
            try:
                bot.step(get_prices())
            except (OSError, ValueError) as e:
                print("Price fetch failed, retrying:", e)
                for past in bot.history.values():
                    past.clear()    # don't compare against stale prices
            time.sleep(POLL_SECONDS)
    except KeyboardInterrupt:
        print(f"\nStopped. Cash {bot.cash:.2f}, open positions: {list(bot.open) or 'none'}")

if __name__ == "__main__":
    main()
