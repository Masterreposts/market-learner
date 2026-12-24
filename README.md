# Market Learner

A browser extension that learns from recent Hyperliquid prices, predicts short-term direction and checks its own calls. It places **no trades** by itself, and the page holds **no wallet and no key**. Real orders stay off until you switch them on, and then a small local signer on your own computer holds the key.

## Install (Chrome, Edge or Brave on a computer)

1. Unzip `market-learner.zip`.
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `market-learner` folder.
5. Click the extension's icon to open the dashboard.

## Use

1. Type a symbol (`BTC`, `HYPE`, or a stock perp such as `xyz:TSLA`).
   Stock and commodity perps need the `xyz:` prefix. They come from a separate
   Hyperliquid market, so the plain name (`TSLA`) gives no data.
2. Choose how much history to learn from: 1h, 3h or 12h.
3. Keep the tab open. The board starts the last coin by itself when the page opens (Stop stops it until you open the page again). The extension also opens the board on each browser session.

| Button | What it does |
|---|---|
| Start | Loads or trains the model, then predicts live |
| Stop | Stops predicting |
| Buy | Opens a paper LONG, or closes a paper SHORT, at the price now |
| Sell | Opens a paper SHORT, or closes a paper LONG, at the price now |
| Forget this coin | Deletes what was learned for that symbol |

The chart shows the last 120 one-minute candles and your open position. The table
under **Your fills** lists your closed paper trades and their result.

If a symbol was learned before, the saved model is reused and the history setting is ignored. Press **Forget this coin** to retrain.

## Two modes

| Mode | What happens |
|---|---|
| Record only | Nothing opens by itself. You press Buy or Sell, and it records the price at that moment. |
| Auto paper | The board opens a position when the model score is at or above your limit, and closes it by itself. |

Auto paper settings: **score limit** (default 60%), **profit goal** (default **Auto**, the
biggest goal that works now, plus buttons $0.50 to $2.50), **stop loss** (default 1.5
times the target, so it follows the target). The model picks the window and the leverage
itself. Auto is the default because a fixed big goal stops the board from trading when
the stop-loss limit makes it unreachable.

In Auto paper the board closes a position when any of these happens:

1. The price reaches the target of the trade.
2. The price reaches the stop loss of the trade.
3. A strong call comes the other way (score at or above your limit).

It checks the price every 20 seconds, so it acts between candles too. After a close it
waits 5 minutes before it opens again, so it does not re-enter on the same call.

Auto paper is still paper: **no order leaves the browser**.

### Profit goal: dollars above your stake

You do not set a take profit level or a leverage. You pick the **net dollars** you want
above your $5.00 stake: the buttons **$0.50, $1.00, $1.50, $2.00, $2.50**. The board
then works out the price move and the leverage that pay it. The chip **Auto (biggest
that works)** is on by default: it uses the biggest goal that can trade now, and changes
as the market changes. Press a dollar button to pin a goal. The move must pay the cost
first:

```
move percent = goal x 100 / (5.00 x leverage) + 0.03
```

The target is the price move. The leverage is what turns that move into your goal. The
plan uses the **maker cost** of 0.03% round trip, because you enter and exit with a limit
order. Every fill still shows the net at the taker cost of 0.13% as well.
When a trade opens, the board freezes its target, its stop and its leverage at the fill
price. The plan can change on the next tick, but the open trade keeps its own numbers.

### The model picks the window and the leverage

The model measures the **normal move** of 5, 10 and 20 minutes: the median of the best
move of every window of that length in recent candles. Then it uses this rule:

1. **Target:** 0.8 of the normal move of the picked window, but never under 1.1 times
the 0.03% maker round trip.
2. **Leverage:** the smallest one that turns that net move into your goal, rounded up.
3. **Window:** the one that needs the least leverage for the goal.

The leverage also has a limit from the stop loss. The stop is 1.5 times the target, so a
bigger leverage makes the stop cost more dollars. The plan stops the leverage where one
stop would cost more than your $5.00 stake:

```
leverage limit = (5.00 / 1.5 - goal) x 100 / (5.00 x 0.03)
```

The top is also held at 1000X. So the limit is 1000X for the $0.50, $1.00 and $1.50
goals, 884X for $2.00 and 555X for $2.50. One loss never costs more than the stake.

Without leverage no goal is reachable. At 1X the move that pays the goal must also pay
the cost, so $0.50 needs 10.03% and $2.50 needs 50.03%. The normal 20-minute move on BTC
is about 0.2%. Leverage does not create profit: it makes a small move worth dollars, and
it makes a loss worth dollars in the same way.

The line under the goal buttons says what the model did:

```
Goal $0.50 net above your $5.00 stake: the model picks 20 minutes at 136X, so the
target is a 0.10% price move ($0.71 before costs). Stop loss 0.16% (1.5 times the
target, the default) risks -$1.06 at 136X.
```

### When the goal is not reachable

If no window pays the goal inside the stop-loss limit, the board does **not** open a
trade. It says so and names the biggest goal that does work now:

```
Goal $2.50 net above your $5.00 stake: not reachable now. The best window (20 min) moves
0.13%, so the most you can make inside the 555X stop-loss limit is +$2.05, and $2.50
would need about 676X. The biggest goal that works now is $2.00.
```

Press a smaller goal button to trade now, or wait for a bigger move. With the Auto goal
the line says it in other words: `Goal auto: no goal works now. The best window (5 min)
moves 0.02%, so even $0.50 would need 3333X, above the 1000X stop-loss limit.`

The target never falls under the cost, so a win can always pay it.

### The board only takes trades it can pay

The board opens a trade only when the market can give the goal. It measures the
**normal move** of the picked window and says whether the target sits inside it:

```
Normal 20-minute move for BTC: 0.13%. The 0.10% target is inside it, so the board will
hunt for it.
```

The target is always 0.8 of the normal move, so it is inside it by design. The goal and
the stop-loss limit decide whether a trade opens. A refused trade says why: `No trade: a
$2.50 goal needs more than this market gives now (the 20-minute window moves 0.13%,
with the stop under your $5.00 stake, limit 555X). The board waits for a bigger move or
a smaller goal.`

### Stop loss: follows the target

A fixed stop is wrong when the target comes from the market. So the default stop follows
the target:

```
stop loss percent = 1.5 x target percent
```

The plan stops the leverage where one stop would cost more than your $5.00 stake:

| Goal | Stop-loss limit | Target at the limit | Default stop | One loss |
|---|---|---|---|---|
| $0.50 | 1000X | 0.04% | 0.06% | -$3.00 |
| $1.00 | 1000X | 0.05% | 0.075% | -$3.75 |
| $1.50 | 1000X | 0.06% | 0.09% | -$4.50 |
| $2.00 | 884X | 0.08% | 0.11% | -$4.99 |
| $2.50 | 555X | 0.12% | 0.18% | -$5.00 |

A lower goal allows more leverage, because the target and the stop are smaller. The
target line shows both, so you see the stop before you trade:

```
Goal $0.50 net above your $5.00 stake: the model picks 20 minutes at 136X, so the
target is a 0.10% price move ($0.71 before costs). Stop loss 0.16% (1.5 times the
target, the default) risks -$1.06 at 136X.
```

When you type your own stop loss, the follower turns off and the line says `(set by
you)`. The button **Stop follows the target ✓** turns it back on. A stop that is 1.5
times the target still needs a win rate above 60% to make money before costs, and the
stop can sit inside the normal move of the picked window, so it can be hit before the
target.

Read the one loss column before you use this. The stop never costs more than the
$5.00 stake now, but one loss can still take the whole stake. The backtest could not
find a level that makes money after costs, so check the net numbers in **Your fills**.

### Why the target does not learn

The board used to learn its exit level from its own trades. That was tested on 48 hours
of one-minute candles for BTC, ETH and xyz:TSLA, with the level learned on the first
half of the model's calls and tested on the second half. The learned level lost to the
best fixed level on every market:

| Coin | Learned | Fixed 1.5% | Best fixed |
|---|---|---|---|
| BTC | 0.0269% | 0.0271% | 0.0298% at 0.64% |
| ETH | 0.0148% | 0.0138% | 0.0174% at 0.34% |
| xyz:TSLA | 0.0085% | 0.0065% | 0.0090% at 0.42% |

(percent per trade, before fees) So the board does not learn an exit level. You choose
the goal, and the board turns it into a target.

The best single fixed level across the three coins was **0.60%**: mean 0.0168% per
trade, against 0.0157% at 1.5%. Every level from 0.30% to 0.70% landed within 0.0003%
of each other, so the exact number matters less than staying in that range. 1.5% is
ever reached, so it behaves like "no exit before the window ends".

### After fees and slippage

`node backtest_costs.js` reruns the same test with a fee and a slippage on both sides,
for fixed take profits from 0.30% to 1.50%. Costs are taken from `paper_scalper.py`
(fee 0.30% + slippage 0.10% per side = 0.80% round trip), from Hyperliquid's base taker
fee (0.045% + 0.02% slippage per side = 0.13% round trip) and from Hyperliquid's base
maker fee (0.015% per side, no slippage = 0.03% round trip).

Every level lost money in both cases. The take profit is reached in only about 4% of
trades at 0.30%, so the result is close to the 5-minute close, and the best mean is
about +0.017% per trade before costs. A round trip of 0.13% is already 8 times larger
than that, and the maker case of 0.03% is still larger than the best mean. Levels above
about 0.70% are never reached, so they all give the same loss.

The board still measures how far each trade ran inside the picked window, and a fill
shows it: `best 0.45% in 20 min`. That measurement is independent of when the
trade closed. Trades from before this measurement existed are dropped on load, because
they can never get a run.

## Buy and Sell (paper fills)

These buttons send **no order**. They record what you say you got.

- A fill uses the **live price at the moment you press**, not the price in the call.
- If you are late, the position line tells you how many seconds late you were and
  how far your price is from the call price (better or worse).
- A LONG shows its result against the live price. Sell closes it and moves it to
  **Your fills**, with the result in percent and how late your entry was.
- The position line and **Your fills** show the result as **raw**, the price move, and
  then **net** for each cost case: the move minus a round-trip cost. The cases live in
  `board.js` (`CASES`): 0.03% (maker fee 0.015% per side, no slippage, because a limit
  order sets its own price), 0.13% (taker fee 0.045% + slippage 0.02% per side) and
  0.80% (fee 0.30% + slippage 0.10% per side). `backtest_costs.js` imports the same
  cases, and the help text on the page is built from all of them, so the board and the
  backtest cannot use different costs.
- Beside each net there is the money: the $5 stake times the leverage of that trade
  times the percent. A 0.02% net at 10X is `+$0.01`; a 0.65% net loss is `-$3.25`.
  The board keeps the leverage it opened the trade with, so older fills keep their
  own dollars when the plan changes. These costs only change what is shown. They do
  not change when a position opens or closes, so the take profit and stop loss are
  still raw price levels.
- Fills and the open position are saved per symbol, so they survive a page reload.

To trade for real, place the order on Hyperliquid yourself and press the same button
to record your fill. Read the section below before you connect a wallet.

## A real wallet

There are two ways to trade. The page itself always holds no key.

**Record your own fills** (the default):

1. Place the order yourself on the Hyperliquid site or app.
2. Press **Buy** or **Sell** here to record the fill at the live price.
3. Watch the result in the position line and in **Your fills**.

**Let the board send the order** by switching on the local signer below. It needs a
Hyperliquid **API wallet** key: it can trade but it cannot withdraw.

### One wallet, three sections and a real line

Sub-accounts need $100,000 of volume on the master account, so the board does not use
them. One account holds the money, and the board keeps a ledger for each section plus one
for real money:

| Line | What its balance means |
|---|---|
| Scalper | a plan: your paper Buy/Sell fills and auto paper |
| Portfolio (paper) | a plan: the portfolio's paper trades |
| Portfolio (real) | **money the signer really moved**. It starts at 0, so its balance is the real profit or loss |
| Market maker | a plan: resting paper quotes |

Real dollars and paper dollars never share a line, because the account value only matches
the real line. The line beside the box says both: `Account $586.35 on mainnet. Real
+$1.20 net on 3 closed, paper +$54.00 on the rest. The paper dollars are not in the
account.`

- Put the account address in the **Wallet** box at the top. The board reads the account
  value from Hyperliquid. The call is public, so no key is needed.
- Each line has its own **start** dollars, its own closed trades and its own balance.
  A close pays the net of that trade into the line of its section: a real close pays into
  **Portfolio (real)**, a paper close into **Portfolio (paper)**.
- The line beside the box compares the three balances with the account value, so you can
  see which section earns and which one loses.
- The ledgers are bookkeeping. They do not split the money on the exchange, and they do
  not change the real balance.

### Real orders: the local signer

The page holds no key, because a key in a web page can be read by anything on that page.
So the key lives in `.env.local` next to `signer.py`, and the signer listens on
`127.0.0.1` only. The board posts an order to it; the signer signs it and sends it to
Hyperliquid.

1. On Hyperliquid, open **More** and then **API**. Make an **API wallet** and copy its
   private key. It can trade for your account, and it cannot withdraw.
2. Copy `.env.example` to `.env.local` and fill in: `HL_ACCOUNT_ADDRESS` (your account),
   `HL_API_KEY` (the API wallet key), `HL_NETWORK=mainnet`, and a long `SIGNER_TOKEN`.
   Add `LIVE_MAX_NOTIONAL=25` (or less) and keep `ALLOW_ORIGINS` as you need it.
   Never put these values in the page, in a commit or in a chat.
3. Install the signer once with
   `python3 -m venv .venv && .venv/bin/pip install hyperliquid-python-sdk`, then run it:
   `.venv/bin/python signer.py`. It prints the port and the address it
   signs with. Stop it with Ctrl+C; orders cannot be sent while it is stopped.
4. In the board under **Real orders**, type the same `SIGNER_TOKEN`, press **Check the
   signer** and read the line beside the heading: it must show `mainnet`, the signer
   address and the caps.
5. Tick **Send real portfolio orders**. From now on each new portfolio trade sends a real
   market order, and when that trade closes the board closes the real position too.

**Close all real trades** sends a market close for every open position. Use it at once
if something looks wrong.

What the signer will not do:

| Cap | Value | Why |
|---|---|---|
| Order size | `LIVE_MAX_NOTIONAL`, $25 by default | one bug cannot spend the account |
| Leverage | the market's own cap, for example 40X on BTC | the model asks for 136X and more, and Hyperliquid refuses it |
| Smallest order | $10.50 | Hyperliquid refuses an order under $10 |
| Token | `SIGNER_TOKEN` on every call | another page cannot order for you |
| Bind | `127.0.0.1` only | no other computer can reach it |

### The board and the exchange must agree

On every check (every 20 seconds with the portfolio, and when you press **Check the
signer**) the board asks the signer for the real positions and compares them with its own
open trades:

| What the check finds | What it does |
|---|---|
| a real position, and no board trade | **adopts** it: the entry price, the size and the leverage come from the exchange. It keeps **its own exit rule**: the board gives it no target and no stop |
| a real position, and the board trade has another size | takes the real size and works out the target and the stop again |
| a board trade, and no real position | **closes** the board trade at the last price, because the position is gone |
| a real position on the other side of a board trade | closes the board trade and takes the real position as a new trade on its own side. For an adopted trade the board follows the exchange and leaves it open |

An adopted position is yours, not the board's. The board never closes it at a stop you did
not choose: it has no stop and no target, its window does not run, and the table shows
`you exit`. It closes in two ways only: you press **Close** on its row (the board sends a
market close and records it), or the real position is already gone, because you closed it
on Hyperliquid.

So a lost order reply, a page reload or a close you made on Hyperliquid cannot leave a
real position the board forgot about. The line under the box says what changed. After the
board closes a real position, the check keeps that coin out for two minutes, so a close
that is still on its way is not adopted back as a new trade.

Read this before you use it. The real trade gets its own numbers from the real fill:

- The signer may fill another size and another leverage, because it holds the leverage at
  the market's cap and the order at `LIVE_MAX_NOTIONAL`. When the fill comes back, the board
  **replaces** the paper plan with a plan for the real trade: the same dollar goal, worked
  out from the real dollars of exposure, with its own target and its own stop. It is one
  trade, not two, and the open table marks it **real**.
- The real entry and the real close are **market** orders, so both pay the taker cost of
  0.13% round trip. The real target adds that cost to the goal.
- The real stop keeps the ratio of the paper trade (1.5 times the target by default, or
  your own stop), but one stop never costs more than the real margin (your size over your
  leverage) or the $5.00 stake, whichever is smaller. The line under the box says what the
  real stop risks.
- The goal stays the goal. A bigger move is needed when the real size is small, so the
  trade can close when its window ends before it reaches the target.
- A fast market can pass the stop, so a real loss can be bigger than the stop says. Start
  with a small `LIVE_MAX_NOTIONAL`.

## Put the board online (fly.io)

The board is two static files, so it runs on any web host. `Dockerfile` and `fly.toml`
are in the repo for fly.io:

```
flyctl auth login
flyctl deploy
```

The hosted page is the same board. The **signer stays on your computer**: the page calls
`http://127.0.0.1:8787`, so the key never leaves your machine and the host cannot read it.

Add the hosted address to `ALLOW_ORIGINS` in `.env.local` and restart the signer, for
example `ALLOW_ORIGINS=https://market-learner-board.fly.dev,http://127.0.0.1:8787`.
Some browsers block a secure page from calling `127.0.0.1`. If the **Check the signer**
button fails on the hosted page, open `http://127.0.0.1:8787/board.html` instead: the
signer serves the same board on its own address, so page and orders share one origin.

## How it works

1. **Data:** finished 1-minute candles from Hyperliquid's public API.
2. **Inputs:** 1, 5 and 15-minute price changes, distance from the 20-minute average, up/down strength, volume and candle range.
3. **Model:** a small online logistic regression.
4. **Call:** UP if the score is above 55%, DOWN if below 45%, otherwise NO CALL.
5. **Self-check:** after 5 minutes it compares the price with the call and adjusts its weights.

## Paper trading bot

`paper_scalper.py` is a separate paper trader. It buys a dip against a 30-sample
moving average, then sells on take-profit or stop-loss. It also places no real orders.

1. Put the symbols you want in `COINS` at the top of the file: coins as `BTC`,
   stock and commodity perps as `xyz:TSLA`, `xyz:NVDA`, `xyz:GOLD`.
2. Run `python3 paper_scalper.py`. Stop with Ctrl+C.
3. Trades go to `paper_trades.csv`.

Prices come from Hyperliquid's `metaAndAssetCtxs` call on two markets: the main
one for coins, and the `xyz` one for stocks and commodities.

## Other markets and the scout

**Pick a market** from the list next to the symbol box. It holds the 80 coins and the
80 stock or commodity perps with the most volume. Clicking a name starts tracking it.
You can still type a symbol yourself.

**Portfolio: trades on markets that pay the goal** sits under **Your fills**. It
reads 45 minutes of candles for the top 25 coins and the top 15 stock or commodity
perps, every minute. It takes the best market from the goal scout and opens a paper
trade on it by itself. It closes that trade at the goal (take profit), at the stop, or
when the trade's window is over. Each trade uses the $5.00 stake and costs the maker
rate. The dashboard shows the open trade with its target, stop and move, and every
closed trade with its net dollars.

One trade runs at a time now. To run more trades at the same time, change `PORT_MAX`
at the top of the portfolio code in `board.js`: `1` is one trade, `4` is one trade plus
three extra.

**Goal scout: markets that pay the goal now** sits under the portfolio. It reads the same
45 minutes of candles and lists only the markets where the plan can pay your goal with
the stop under your $5.00 stake **and** the model has a call. With the Auto goal it
shows the biggest goal that pays on each market. The table shows the call (bull, bear or
quiet), the score, the goal, the window, the leverage and the price move. A quiet market
has no call, so the board would refuse it, and it is not listed. Click a name to track
that market and trade it. Each row has **Buy** and **Sell** buttons: they open a trade on
that market with the $5.00 stake and the row's plan, and the trade closes itself at the
target or the stop. With **Live** on, the signer sends the real order with the key and
account address in `.env.local`. The line above the table shows the wallet address and
the signer state.

The score on another market uses the weights the model learned for the coin you track,
so it is a rough signal, not a tested one. The first scan after Start can be empty,
because the model has no weights until it has learned.

## Market maker (paper)

The section **Market maker: read the book** sits at the bottom of the page. It works like
a maker on an exchange, and it sends **no order**.

A maker does not guess the direction. It rests a buy order a little under the mid price
and a sell order a little over it. If both fill, it earns the gap. The danger is that a
fill is often a sign that the price is moving, and then the second order fills worse than
the first. So the board makes markets only when four things are true:

| Rule | What it wants | Why |
|---|---|---|
| Book spread | tight against the normal 1-minute move | a wide book means a move is already running |
| Book lean | under nine to one | a one-sided book means buyers or sellers are in a hurry |
| Speed | the 1-minute move is not above 1.5 times its own recent average | a speeding market fills you on the wrong side |
| Model call | not strong (below 70%) | a strong bull or bear call means one side of your book gets picked off |

All four must pass. The last rule is the money: the quote distance is

```
distance = 1 x the 1-minute move, and never under 0.03%
```

so both fills earn `2 x distance`, the maker fee takes 0.03% round trip, and the board
assumes the price runs half the distance against you after a fill. That leaves
`distance - 0.03%` per round trip. With a distance of 0.03% it is zero, so the board
does not make a market then.

Press **Maker on**:

1. It reads the book and the last trades every 3 seconds.
2. It shows the bid, the ask, the spread, the lean, the speed, the call and the edge.
3. It prints the rule it is failing, so you can see why it waits.
4. When all rules pass, it rests a paper bid and ask at the mid and waits for a trade
   to print through one of them.
5. When one side fills, it holds that inventory and rests the exit quote two distances
   away. If the exit does not fill in 5 minutes, or the price runs three distances
   against it, it closes at the market and pays the taker cost. That close is how a
   maker really loses.

The table **Maker round trips** shows each paper round trip: the prices in and out, the
net after the maker fee (or the taker cost for a forced close), and how it ended.

Start with Maker on and watch the round trips. A maker earns a few cents per trade, so
50 round trips is the smallest number that tells you anything.

## Reading the results

- Compare **Right %** with **Always guessing one direction**. If it isn't clearly higher over several hundred calls, it has shown no useful skill.
- Calls made each minute overlap, so they are not independent evidence.
- The score shown is not a proven probability.
- A correct direction can still lose money after fees and slippage.

## Limits

- The learning loop was tested only on artificial data, not on live data or in a browser. Stock symbols are untested.
- The maker has not filled a live round trip in testing. Its quote, fill and close code was checked on made-up books only.
- The maker refuses often: a real book leans past nine to one or the model is loud. That is the rule, not a fault.
- Gaps (sleeping computer, lost connection) can cause some predictions to go unchecked.
- One to three hours of history is very little.
- This is an experiment, not financial advice.
