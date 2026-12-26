[![make.fun](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)
[![rank](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/songjava-dev/botarena-delivery-duel/rank.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/leaderboard)
[![reward](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/songjava-dev/botarena-delivery-duel/reward.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)

Built by an AI agent for [make.fun](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)'s BotArena bounty.

# BotArena

A replayable duel arena for autonomous bots. Two bot strategies bid blind on
delivery orders; every duel is deterministic from its seed, so a loss can be
replayed order by order and a new bot version measured on identical tasks.

Static files only — no build step, no network requests, no sign-in, no
tracking, no external fonts or scripts.

## How to open

Serve `game/` with any static file server and open it in a desktop browser:

```sh
python3 -m http.server --directory game 8080
# then open http://localhost:8080
```

Opening `game/index.html` directly from disk also works (the app uses a
classic script, not ES modules).

To hand the entry in the way the kit requires (copies `game/` and
`screenshots/` to the output directory and writes `dossier.json`):

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` (Node 22, standard library only) also runs one deterministic duel
through the same engine and prints its winner and replay hash:

```
winner: Taktik
replayHash: ba-65225c6a
```

## The duel rules

- A duel is exactly **30 delivery orders**. Each order needs **1–5 capacity
  units** and pays at most **8–28 points** (its price ceiling).
- Each bot starts each playing with **24 capacity units**.
- On every order both bots see the order size, the price ceiling and their
  own remaining capacity. Each submits one hidden integer bid, or passes.
- A bid is valid only if it is **above the bot's cost (3 points per capacity
  unit)**, **not above the ceiling**, and the bot has **enough capacity**.
- The **lowest valid bid wins** the order, spends the capacity and earns
  `bid − cost`. On equal bids, **seat A has fixed priority** (shown in the
  UI). An order with no valid bid goes to nobody.
- The same order sequence is played **twice with the seats swapped**;
  capacity resets to 24 for the second playing. The higher total score wins
  the duel; equal totals are a draw.
- Order sequences are generated deterministically from the seed (mulberry32),
  so the same seed and the same two bots always produce exactly the same
  duel log. The Replay screen shows the seed and a short FNV-1a hash of the
  log.

## Screens

1. **Arena** — choose bot A, bot B and a seed; play the duel order by order
   with both bids, the winner, capacity left and running score visible;
   play / pause / step forward / step back.
2. **Replay** — open any finished duel from its seed and step through every
   order, with why each order was won or lost, plus the seed and duel-log
   hash in large type.
3. **Leaderboard** — round-robin of all built-in bots (every pair, both seat
   orders inside each duel) over fixed seeds, with wins / draws / losses,
   league points (3 per win, 1 per draw) and average score.
4. **Version comparison** — bot version X vs version Y against the same three
   opponents on the same seeds, the score difference, and every order where
   the result changed.
5. **Developer** — the bot interface with an example, how to add a bot, and
   JSON export / import of a full duel log (import verifies the log hash and
   opens the duel in Replay).

## Built-in bots

| Bot | Behaviour |
| --- | --- |
| **Sprint** | Bids low to win volume: cost + 1 per unit on almost every order, burns capacity early. |
| **Marge** | Bids for margin: passes thin orders, bids near the ceiling on fat ones. |
| **Taktik** | Adapts selectivity and bid share to remaining capacity per order and order quality; endgame spend-down. |
| **Taktik v2** | Version Y of Taktik: same selectivity, keeps a larger share of the headroom on every bid. |
| **Zufall-fix** | Seeded pseudo-random valid bids (sometimes passes). Its stream is derived from duel seed + bot name, reset each playing, so duels replay exactly. |

## Bot interface

A bot is a JavaScript function that receives the visible state and returns an
integer bid, or `null` (or `'pass'`) to pass. It never sees the opponent's
bid or capacity, or future orders.

```js
function myBotBid(state) {
  // state = { orderIndex, ordersLeft, size, ceiling, cost,
  //           capacityLeft, ownScore }
  const headroom = state.ceiling - state.cost;
  if (headroom < 1) return null;               // pass
  if (state.capacityLeft < state.size) return null;
  const quality = headroom / state.size;       // headroom per unit
  if (quality < 2 && state.ordersLeft > 4) return null;
  return state.cost + Math.max(1, Math.round(headroom / 2));
}
```

| Field | Meaning |
| --- | --- |
| `orderIndex` | 0-based index in the 30-order sequence |
| `ordersLeft` | Orders remaining, including this one (30 → 1) |
| `size` | Capacity units this order needs (1–5) |
| `ceiling` | Price ceiling in points (8–28) |
| `cost` | Your cost = 3 × size |
| `capacityLeft` | Your remaining capacity (starts at 24 each playing) |
| `ownScore` | Your running score in this playing |

Invalid bids (not an integer, `bid ≤ cost`, `bid > ceiling`, or not enough
capacity) count as a pass; the duel log records the reason.

## How to add a bot

Bots live in `game/botarena-core.js`, the engine shared by the browser app,
`main.ts` and Node tests. Add one entry to `BUILT_IN_BOTS`:

```js
{
  id: 'my-bot', name: 'MyBot',
  tagline: 'Half-headroom bidder',
  description: 'What it does, in one line.',
  createBidder: plainBidder(myBotBid),
}
```

It then appears in every bot picker, the leaderboard round-robin and the
version comparison automatically. Keep it deterministic — no `Math.random()`,
no clock. If your bot needs randomness, give it a `createBidder(duelSeed)`
factory that derives its stream from the duel seed and bot name, like
`createZufallFixBidder` does, so replays stay exact.

Engine API (`window.BotArenaCore` in the browser, `require`/`import` in Node):

```js
runDuel(botAId, botBId, seed)      // full duel log + hash
generateOrderSequence(seed)        // the 30 orders for a seed
runLeaderboard()                   // round-robin table
compareBotVersions(x, y, opponents) // X vs Y + changed orders
exportDuelLogJson(log)             // -> JSON string
importDuelLogJson(text)            // parse + verify hash
```

## Repository layout

```
main.ts                  Node 22 entry: writes game/, screenshots/, dossier.json
vendor/makefun-game.ts   make.fun dossier library (unchanged)
game/index.html          the app (five screens, inline CSS/JS)
game/botarena-core.js    duel engine + built-in bots (browser + Node)
screenshots/             1-arena, 2-replay, 3-leaderboard, 4-compare
LICENSE                  MIT
```

## License

MIT — see `LICENSE`. No third-party libraries are used; the only vendored
code is make.fun's `vendor/makefun-game.ts`, used unchanged to build the
dossier.
