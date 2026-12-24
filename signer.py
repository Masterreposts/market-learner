"""Local order signer for the Market Learner board.

It holds your Hyperliquid API wallet key in .env.local, and it is reachable only on
127.0.0.1. The board posts an order here; this file signs it and sends it to
Hyperliquid. The key never goes into the browser.

Run:
    .venv/bin/python signer.py

Endpoints (all but /health need the header x-signer-token):
    GET  /health          what the signer sees: network, account, caps, position count
    GET  /board.html      the board itself, so page and orders share one origin
    POST /order           {"coin","side":"LONG"|"SHORT","notional","lev"?} market order
    POST /close           {"coin"} close that market's position at the market
    POST /close-all       close every open position at the market
"""
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = {"mainnet": "https://api.hyperliquid.xyz", "testnet": "https://api.hyperliquid-testnet.xyz"}
MIN_NOTIONAL = 10.5          # Hyperliquid refuses an order under $10; keep a small margin
STATIC = {"/": "board.html", "/board.html": "board.html", "/board.js": "board.js"}


def load_env(path):
    """Read KEY=VALUE lines into os.environ. Later lines win; # starts a comment."""
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip().strip('"').strip("'")
            if not v and os.environ.get(k):     # an empty line does not hide a shell value
                continue
            os.environ[k] = v


load_env(os.path.join(HERE, ".env.local"))

NET = (os.environ.get("HL_NETWORK") or "mainnet").lower()
if NET not in BASE:
    sys.exit("HL_NETWORK must be mainnet or testnet")
BASE_URL = BASE[NET]
ACCOUNT = (os.environ.get("HL_ACCOUNT_ADDRESS") or "").strip()
KEY = (os.environ.get("HL_API_KEY") or os.environ.get("HL_AGENT_PRIVATE_KEY") or "").strip()
TOKEN = (os.environ.get("SIGNER_TOKEN") or "").strip()
MAX_NOTIONAL = float(os.environ.get("LIVE_MAX_NOTIONAL") or 25)
STATE_DIR = "/data" if os.path.isdir("/data") else HERE
STATE_FILE = os.path.join(STATE_DIR, "state.json")
PORT = int(os.environ.get("SIGNER_PORT") or 8787)
HOST = os.environ.get("SIGNER_HOST") or "127.0.0.1"
ORIGINS = [o.strip() for o in (os.environ.get("ALLOW_ORIGINS") or "").split(",") if o.strip()]

if not KEY or not TOKEN:
    sys.exit("Set HL_API_KEY and SIGNER_TOKEN in .env.local first (copy .env.example).")

from eth_account import Account                       # noqa: E402
from hyperliquid.exchange import Exchange             # noqa: E402
from hyperliquid.info import Info                     # noqa: E402

WALLET = Account.from_key(KEY)
INFO = Info(base_url=BASE_URL, skip_ws=True)
EX = Exchange(WALLET, base_url=BASE_URL, account_address=ACCOUNT or None,
              timeout=15)
LOCK = threading.Lock()        # one order at a time, so sizes cannot race


def meta_of(coin):
    """Size decimals and the market's own leverage cap. None if the market is unknown."""
    try:
        for dex in ("", "xyz"):
            m = INFO.meta(dex=dex) if dex else INFO.meta()
            for u in m["universe"]:
                if u["name"] == coin:
                    return u
    except Exception:
        pass
    return None


def mid_of(coin):
    dex = coin.split(":")[0] if ":" in coin else ""
    mids = INFO.all_mids(dex=dex) if dex else INFO.all_mids()
    if coin not in mids:
        raise ValueError(f"no price for {coin}")
    return float(mids[coin])


def positions():
    """The real positions, with the numbers the board needs to plan a real trade."""
    if not ACCOUNT:
        return []
    out = []
    for dex in ("", "xyz"):
        try:
            st = INFO.user_state(ACCOUNT, dex=dex) if dex else INFO.user_state(ACCOUNT)
        except Exception:
            st = {}
        st = st or {}
        for p in st.get("assetPositions", []):
            pos = p.get("position") or {}
            szi = float(pos.get("szi") or 0)
            if abs(szi) <= 0:
                continue
            lev = (pos.get("leverage") or {}).get("value") or 1
            out.append({"coin": pos.get("coin"), "szi": szi,
                        "entryPx": float(pos.get("entryPx") or 0),
                        "positionValue": abs(float(pos.get("positionValue") or 0)),
                        "lev": int(lev),
                        "upnl": float(pos.get("unrealizedPnl") or 0)})
    return out


def fill_of(res):
    """The fill part of an order response, or None."""
    try:
        st = res["response"]["data"]["statuses"][0]
    except Exception:
        return None
    return st.get("filled") or st.get("resting") or None


def status_of(res):
    """Turn an order response into (ok, text)."""
    try:
        st = res["response"]["data"]["statuses"][0]
    except Exception:
        return False, json.dumps(res)[:300]
    if "error" in st:
        return False, st["error"]
    f = fill_of(res)
    if f:
        return True, f"filled {f.get('totalSz')} at {f.get('avgPx')}"
    return False, json.dumps(res)[:300]


def do_order(body):
    coin = str(body.get("coin") or "").strip()
    if not coin:
        raise ValueError("coin is missing")
    side = "LONG" if str(body.get("side", "")).upper().startswith("L") else "SHORT"
    m = meta_of(coin)
    if not m:
        raise ValueError(f"unknown market {coin}")
    cap = int(m.get("maxLeverage") or 10)
    lev = max(1, min(cap, int(body.get("lev") or 10)))
    mid = mid_of(coin)
    notional = float(body.get("notional") or 0)
    if notional <= 0:
        raise ValueError("notional is missing")
    want = notional
    notional = min(notional, MAX_NOTIONAL)
    sd = int(m.get("szDecimals") or 0)
    sz = round(notional / mid, sd)
    if sz * mid < MIN_NOTIONAL:
        sz = round((MIN_NOTIONAL * 1.02) / mid, sd)     # round up to clear the $10 floor
    if sz <= 0:
        raise ValueError(f"{coin} needs a bigger order: {sz} is under one step")
    last_err = None
    for attempt in range(3):
        try:
            with LOCK:
                EX.update_leverage(lev, coin, is_cross=True)
                res = EX.market_open(coin, side == "LONG", sz, px=mid, slippage=0.01)
            ok, text = status_of(res)
            last_err = None
            break
        except Exception as e:
            last_err = e
            if "429" not in str(e) or attempt == 2:
                raise
            time.sleep(2 + attempt * 2)
    if last_err is not None:
        raise last_err
    # Report the real fill, not the price we asked for: the board works out the target and
    # the stop of the real trade from these numbers.
    f = fill_of(res) or {}
    avg = float(f.get("avgPx") or mid)
    filled = float(f.get("totalSz") or sz)
    return {"ok": ok, "coin": coin, "side": side, "now": text, "mid": mid, "sz": filled,
            "avgPx": avg, "notional": round(filled * avg, 2), "lev": lev,
            "capped": lev < int(body.get("lev") or lev) or want > MAX_NOTIONAL}


def do_close(body, all_=False):
    coin = str(body.get("coin") or "").strip()
    out = []
    with LOCK:
        if all_:
            todo = [(p["coin"], p["szi"]) for p in positions()]
        else:
            if not coin:
                raise ValueError("coin is missing")
            szi = [p["szi"] for p in positions() if p["coin"] == coin]
            if not szi:
                raise ValueError(f"no open position on {coin}")
            todo = [(coin, szi[0])]
        for c, szi in todo:
            res = EX.market_close(c, sz=abs(szi), slippage=0.01)
            ok, text = status_of(res)
            out.append({"coin": c, "ok": ok, "now": text})
    return {"ok": all(o["ok"] for o in out), "closed": out}


class Handler(BaseHTTPRequestHandler):
    server_version = "MLSigner/1.0"

    def log_message(self, fmt, *a):        # keep one line per request
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % a))

    def send_json(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.cors()
        self.end_headers()
        self.wfile.write(raw)

    def cors(self):
        origin = self.headers.get("Origin") or ""
        allow = "*" if not ORIGINS else (origin if origin in ORIGINS else "")
        if allow:
            self.send_header("Access-Control-Allow-Origin", allow)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "content-type,x-signer-token")
            self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            st = INFO.user_state(ACCOUNT) if ACCOUNT else {}
            bal = ((st.get("marginSummary") or {}).get("accountValue"))
            return self.send_json(200, {"ok": True, "network": NET, "account": ACCOUNT or None,
                                        "signer": WALLET.address, "accountValue": float(bal or 0),
                                        "maxNotional": MAX_NOTIONAL, "minNotional": MIN_NOTIONAL,
                                        "open": positions()})
        if path == "/meta":
            qs = parse_qs(urlparse(self.path).query)
            coin = (qs.get("coin") or [""])[0].strip()
            m = meta_of(coin)
            if not m:
                return self.send_json(404, {"ok": False, "error": f"unknown market {coin}"})
            try:
                mid = mid_of(coin)
            except Exception:
                mid = None
            return self.send_json(200, {"ok": True, "coin": coin,
                                        "maxLeverage": int(m.get("maxLeverage") or 10),
                                        "szDecimals": int(m.get("szDecimals") or 0),
                                        "mid": mid})
        if path == "/positions":
            return self.send_json(200, {"ok": True, "network": NET, "open": positions()})
        if path == "/state":
            try:
                with open(STATE_FILE, encoding="utf-8") as f:
                    data = json.load(f)
            except Exception:
                data = {}
            return self.send_json(200, data if isinstance(data, dict) else {})
        name = STATIC.get(path)
        if not name:
            return self.send_json(404, {"error": "not found"})
        fp = os.path.join(HERE, name)
        if not os.path.exists(fp):
            return self.send_json(404, {"error": name + " is not next to signer.py"})
        with open(fp, "rb") as f:
            raw = f.read()
        # On the machine itself the signer hands the board its token so Live turns on
        # by itself there. Remote visitors never get the token.
        remote = (self.client_address[0] if self.client_address else "")
        loopback = remote in ("127.0.0.1", "::1", "::ffff:127.0.0.1") or remote.endswith("127.0.0.1")
        if name == "board.html" and loopback and TOKEN:
            inject = ('<script>window.__LIVE_TOKEN__ = ' + json.dumps(TOKEN) + ';</script>').encode()
            if b"</head>" in raw:
                raw = raw.replace(b"</head>", inject + b"</head>", 1)
            elif b"<!doctype html>" in raw:
                raw = raw.replace(b"<!doctype html>", b"<!doctype html>" + inject, 1)
            else:
                raw = inject + raw
        self.send_response(200)
        self.send_header("Content-Type", "text/html" if name.endswith(".html") else "text/javascript")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        if self.headers.get("x-signer-token") != TOKEN:
            return self.send_json(401, {"ok": False, "error": "wrong or missing token"})
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return self.send_json(400, {"ok": False, "error": "body is not JSON"})
        path = urlparse(self.path).path
        try:
            if path == "/order":
                return self.send_json(200, do_order(body))
            if path == "/close":
                return self.send_json(200, do_close(body))
            if path == "/close-all":
                return self.send_json(200, do_close(body, all_=True))
            if path == "/state":
                os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
                with open(STATE_FILE, "w", encoding="utf-8") as f:
                    json.dump(body, f)
                return self.send_json(200, {"ok": True})
            return self.send_json(404, {"ok": False, "error": "not found"})
        except Exception as e:
            return self.send_json(200, {"ok": False, "error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    if not ACCOUNT:
        sys.stderr.write("HL_ACCOUNT_ADDRESS is empty: set it, or the agent key may not trade.\n")
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"signer up on http://127.0.0.1:{PORT} ({NET}), signer {WALLET.address}, "
          f"account {ACCOUNT or 'unset'}, max ${MAX_NOTIONAL:.2f} per order")
    srv.serve_forever()
