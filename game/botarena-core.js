// BotArena core engine — sealed-bid delivery-order duels, deterministic from a seed.
//
// A bot is a JavaScript function:  bid(visibleState) -> integer bid | null (pass)
// visibleState = { orderIndex, ordersLeft, size, ceiling, cost, capacityLeft, ownScore }
//   orderIndex  0-based index of this order within the 30-order sequence
//   ordersLeft  orders remaining including this one (30 down to 1)
//   size        capacity units this order needs (1..5)
//   ceiling     price ceiling in points (8..28); a bid may not exceed it
//   cost        your cost for this order = 3 points per capacity unit
//   capacityLeft your remaining capacity units (each playing starts at 24)
//   ownScore    your running score in this playing
// A bid is valid only if cost < bid <= ceiling and capacityLeft >= size.
// The lowest valid bid wins, spends `size` capacity and earns bid - cost.
// Equal valid bids: seat A has fixed priority. No valid bid: nobody gets the order.
// A duel plays the same 30-order sequence twice with the seats swapped; capacity
// resets to 24 at the start of each playing. Higher total score wins; equal is a draw.
//
// This file runs unchanged in the browser (classic script, window.BotArenaCore)
// and in Node (CommonJS / ESM default import), so the app, main.ts and tests
// all share one engine. No network, no dependencies.
(function (global) {
  'use strict';

  var ORDERS_PER_SEQUENCE = 30;
  var START_CAPACITY = 24;
  var COST_PER_UNIT = 3;
  var SEAT_PRIORITY = 'A'; // fixed: seat A wins equal bids (shown in the UI)

  // ---- deterministic randomness -------------------------------------------------

  // mulberry32: small seeded PRNG, identical stream on every platform.
  function createSeededRandom(seed) {
    var a = seed >>> 0;
    return function nextRandom() {
      a = (a + 0x6d2b79f5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // FNV-1a 32-bit over a string, as 8 hex chars. Used for the short duel-log
  // hash and to derive per-bot RNG seeds from (duel seed + bot name).
  function fnv1aHash(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i) & 0xff;
      h = Math.imul(h, 0x01000193);
      h ^= (text.charCodeAt(i) >> 8) & 0xff;
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function deriveBotSeed(duelSeed, botId) {
    return parseInt(fnv1aHash(String(duelSeed) + ':' + botId), 16) >>> 0;
  }

  // The 30 delivery orders for a seed: size 1..5 units, ceiling 8..28 points.
  function generateOrderSequence(seed) {
    var random = createSeededRandom(seed);
    var orders = [];
    for (var i = 0; i < ORDERS_PER_SEQUENCE; i++) {
      orders.push({
        index: i,
        size: 1 + Math.floor(random() * 5),
        ceiling: 8 + Math.floor(random() * 21),
      });
    }
    return orders;
  }

  // ---- built-in bots -------------------------------------------------------------
  // Each bot definition: { id, name, tagline, description, createBidder(duelSeed) }
  // createBidder returns the bid(visibleState) function for one playing. Plain
  // deterministic bots ignore the seed; Zufall-fix derives its RNG stream from
  // duel seed + bot name, reset each playing, so replays reproduce exactly.

  function clampBid(bid, state) {
    if (state.capacityLeft < state.size) return null;
    if (state.ceiling <= state.cost) return null;
    return Math.max(state.cost + 1, Math.min(state.ceiling, Math.round(bid)));
  }

  // Sprint: bids low to win volume — cost + 1 point per unit, takes almost
  // every order until its capacity is gone. Profit per unit is minimal;
  // volume is the bet, and it usually starves itself of capacity early.
  function sprintBid(state) {
    return clampBid(state.cost + state.size, state);
  }

  // Marge: bids for margin — passes thin orders, bids near the ceiling on fat
  // ones, preserving capacity for orders that pay well.
  function margeBid(state) {
    var headroom = state.ceiling - state.cost;
    if (headroom < 6) return null; // not enough margin on the table
    return clampBid(state.cost + Math.ceil(headroom * 0.78), state);
  }

  // Taktik family: adapts to remaining capacity and orders left. Two gauges:
  // capacity per remaining order (pressure) and order quality (headroom per
  // capacity unit). Scarce capacity is reserved for high-quality orders and
  // priced at a larger share of the headroom; plentiful capacity bids a
  // smaller share to win volume; in the endgame it spends capacity that
  // would otherwise be wasted. `share` is the fraction of headroom bid.
  function taktikFamilyBid(state, tuning) {
    var headroom = state.ceiling - state.cost;
    if (headroom < 1 || state.capacityLeft < state.size) return null;
    var quality = headroom / state.size;
    var capacityPerOrder = state.capacityLeft / state.ordersLeft;
    var minQuality;
    var share;
    if (state.ordersLeft <= tuning.endgameOrders) {
      minQuality = 0; share = tuning.shareEndgame;
    } else if (capacityPerOrder >= 1.5) {
      minQuality = tuning.qualityPlentiful; share = tuning.sharePlentiful;
    } else if (capacityPerOrder >= 0.95) {
      minQuality = tuning.qualityBalanced; share = tuning.shareBalanced;
    } else if (capacityPerOrder >= 0.55) {
      minQuality = tuning.qualityTight; share = tuning.shareTight;
    } else {
      minQuality = tuning.qualityScarce; share = tuning.shareScarce;
    }
    if (quality < minQuality) return null; // save capacity for a better order
    return clampBid(state.cost + Math.max(1, Math.round(headroom * share)), state);
  }

  var TAKTIK_TUNING = {
    endgameOrders: 4, shareEndgame: 0.15,
    qualityPlentiful: 1.0, sharePlentiful: 0.45,
    qualityBalanced: 1.6, shareBalanced: 0.58,
    qualityTight: 2.2, shareTight: 0.66,
    qualityScarce: 3.0, shareScarce: 0.74,
  };

  function taktikBid(state) {
    return taktikFamilyBid(state, TAKTIK_TUNING);
  }

  // Taktik v2 (the "Y" version for version comparison): same selectivity
  // thresholds as Taktik, but keeps a larger share of the headroom on every
  // bid (+0.04). It still underbids Marge-style near-ceiling bids, so it wins
  // the same quality orders at a better margin — the comparison screen
  // measures exactly what that change does, order by order.
  var TAKTIK_V2_TUNING = {
    endgameOrders: 4, shareEndgame: 0.15,
    qualityPlentiful: 1.0, sharePlentiful: 0.49,
    qualityBalanced: 1.6, shareBalanced: 0.62,
    qualityTight: 2.2, shareTight: 0.70,
    qualityScarce: 3.0, shareScarce: 0.78,
  };

  function taktikV2Bid(state) {
    return taktikFamilyBid(state, TAKTIK_V2_TUNING);
  }

  // Zufall-fix: seeded pseudo-random. Passes sometimes, otherwise bids a
  // pseudo-random valid price. The stream is derived from duel seed + bot
  // name and reset each playing, so the same duel always replays identically.
  function createZufallFixBidder(duelSeed) {
    var random = createSeededRandom(deriveBotSeed(duelSeed, 'zufall-fix'));
    return function zufallFixBid(state) {
      var headroom = state.ceiling - state.cost;
      if (headroom < 1 || state.capacityLeft < state.size) return null;
      if (random() < 0.14) return null;
      return state.cost + 1 + Math.floor(random() * headroom);
    };
  }

  function plainBidder(bidFn) {
    return function createPlainBidder() {
      return bidFn;
    };
  }

  var BUILT_IN_BOTS = [
    {
      id: 'sprint', name: 'Sprint', tagline: 'Low bids, win volume',
      description: 'Bids cost + 1 per unit on almost every order and burns capacity early. Minimal profit per unit, many orders won.',
      createBidder: plainBidder(sprintBid),
    },
    {
      id: 'marge', name: 'Marge', tagline: 'Margin first',
      description: 'Passes orders with less than 6 points of headroom and bids near the ceiling on the rest. Keeps capacity for fat orders.',
      createBidder: plainBidder(margeBid),
    },
    {
      id: 'taktik', name: 'Taktik', tagline: 'Adapts to capacity & orders left',
      description: 'Selectivity and bid share adapt to remaining capacity per order and order quality; spends down in the endgame.',
      createBidder: plainBidder(taktikBid),
    },
    {
      id: 'taktik-v2', name: 'Taktik v2', tagline: 'Same selectivity, larger share (version Y)',
      description: 'Version Y of Taktik: same selectivity, keeps a larger share of the headroom on every bid. Compare it on the Version tab.',
      createBidder: plainBidder(taktikV2Bid),
    },
    {
      id: 'zufall-fix', name: 'Zufall-fix', tagline: 'Seeded pseudo-random',
      description: 'Pseudo-random valid bids (sometimes passes). Stream derived from duel seed + bot name, so every duel replays exactly.',
      createBidder: createZufallFixBidder,
    },
  ];

  function findBot(botId) {
    for (var i = 0; i < BUILT_IN_BOTS.length; i++) {
      if (BUILT_IN_BOTS[i].id === botId) return BUILT_IN_BOTS[i];
    }
    throw new Error('Unknown bot: ' + botId);
  }

  // ---- duel engine ---------------------------------------------------------------

  // Why a bid does not count, or null when it is valid.
  function bidInvalidReason(bid, order, capacityLeft) {
    var cost = COST_PER_UNIT * order.size;
    if (bid === null || bid === undefined || bid === 'pass') return 'pass';
    if (typeof bid !== 'number' || !Number.isInteger(bid)) return 'not an integer bid';
    if (capacityLeft < order.size) return 'not enough capacity (' + capacityLeft + ' < ' + order.size + ')';
    if (bid <= cost) return 'bid ' + bid + ' is not above cost ' + cost;
    if (bid > order.ceiling) return 'bid ' + bid + ' exceeds ceiling ' + order.ceiling;
    return null;
  }

  function visibleState(order, ordersLeft, capacityLeft, ownScore) {
    return {
      orderIndex: order.index,
      ordersLeft: ordersLeft,
      size: order.size,
      ceiling: order.ceiling,
      cost: COST_PER_UNIT * order.size,
      capacityLeft: capacityLeft,
      ownScore: ownScore,
    };
  }

  function explainOrder(record, nameA, nameB) {
    var cost = record.cost;
    if (!record.winnerSeat) {
      if (record.ceiling <= cost) {
        return 'No valid bid possible: ceiling ' + record.ceiling + ' is not above cost ' + cost +
          ' (' + record.size + ' units x 3). Order goes to nobody.';
      }
      return 'No valid bid (' + nameA + ': ' + (record.validA ? record.bidA : record.reasonA) +
        ', ' + nameB + ': ' + (record.validB ? record.bidB : record.reasonB) + '). Order goes to nobody.';
    }
    var winnerName = record.winnerSeat === 'A' ? nameA : nameB;
    var loserName = record.winnerSeat === 'A' ? nameB : nameA;
    var winnerBid = record.winnerSeat === 'A' ? record.bidA : record.bidB;
    var loserBid = record.winnerSeat === 'A' ? record.bidB : record.bidA;
    var loserValid = record.winnerSeat === 'A' ? record.validB : record.validA;
    var loserReason = record.winnerSeat === 'A' ? record.reasonB : record.reasonA;
    var profitText = 'profit ' + winnerBid + ' - ' + cost + ' = ' + record.profit;
    if (loserValid && loserBid === winnerBid) {
      return 'Equal bids ' + winnerBid + ' = ' + loserBid + ' — fixed seat priority gives the order to seat ' +
        record.winnerSeat + ' (' + winnerName + '), ' + profitText + '.';
    }
    if (loserValid) {
      return winnerName + ' wins with the lowest valid bid: ' + winnerBid + ' < ' + loserName + ' ' + loserBid +
        ', ' + profitText + '.';
    }
    return winnerName + ' is the only valid bidder (' + loserName + ': ' + loserReason + '), bid ' +
      winnerBid + ', ' + profitText + '.';
  }

  // One playing of the sequence: seatABot in seat A, seatBBot in seat B,
  // both starting again at 24 capacity.
  function runPlaying(orders, seatABot, seatBBot, duelSeed, playingNumber) {
    var bidderA = seatABot.createBidder(duelSeed);
    var bidderB = seatBBot.createBidder(duelSeed);
    var capacity = { A: START_CAPACITY, B: START_CAPACITY };
    var score = { A: 0, B: 0 };
    var records = [];
    for (var i = 0; i < orders.length; i++) {
      var order = orders[i];
      var ordersLeft = orders.length - i;
      var bidA = bidderA(visibleState(order, ordersLeft, capacity.A, score.A));
      var bidB = bidderB(visibleState(order, ordersLeft, capacity.B, score.B));
      var reasonA = bidInvalidReason(bidA, order, capacity.A);
      var reasonB = bidInvalidReason(bidB, order, capacity.B);
      var validA = reasonA === null;
      var validB = reasonB === null;
      var winnerSeat = null;
      if (validA && validB) winnerSeat = bidA <= bidB ? 'A' : 'B'; // seat A priority on ties
      else if (validA) winnerSeat = 'A';
      else if (validB) winnerSeat = 'B';
      var profit = 0;
      if (winnerSeat) {
        profit = (winnerSeat === 'A' ? bidA : bidB) - COST_PER_UNIT * order.size;
        capacity[winnerSeat] -= order.size;
        score[winnerSeat] += profit;
      }
      var record = {
        playing: playingNumber,
        index: order.index,
        size: order.size,
        ceiling: order.ceiling,
        cost: COST_PER_UNIT * order.size,
        bidA: typeof bidA === 'number' ? bidA : null,
        bidB: typeof bidB === 'number' ? bidB : null,
        validA: validA,
        validB: validB,
        reasonA: validA ? null : reasonA,
        reasonB: validB ? null : reasonB,
        winnerSeat: winnerSeat,
        winnerBotId: winnerSeat === 'A' ? seatABot.id : winnerSeat === 'B' ? seatBBot.id : null,
        profit: profit,
        capacityAfterA: capacity.A,
        capacityAfterB: capacity.B,
        scoreAfterA: score.A,
        scoreAfterB: score.B,
        why: '',
      };
      record.why = explainOrder(record, seatABot.name, seatBBot.name);
      records.push(record);
    }
    return {
      playing: playingNumber,
      seatA: seatABot.id,
      seatB: seatBBot.id,
      startCapacity: START_CAPACITY,
      records: records,
      scoreA: score.A,
      scoreB: score.B,
      capacityLeftA: capacity.A,
      capacityLeftB: capacity.B,
    };
  }

  // Canonical JSON (sorted keys) so the hash is stable across engines.
  function canonicalJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    var keys = Object.keys(value).sort();
    return '{' + keys.map(function (k) {
      return JSON.stringify(k) + ':' + canonicalJson(value[k]);
    }).join(',') + '}';
  }

  function duelLogHash(log) {
    var copy = {};
    Object.keys(log).forEach(function (k) { if (k !== 'hash') copy[k] = log[k]; });
    return 'ba-' + fnv1aHash(canonicalJson(copy));
  }

  // A full duel: same 30 orders twice, seats swapped. botAId/botBId are the
  // two chosen bots (slots A and B); totals are per slot across both playings.
  function runDuel(botAId, botBId, seed) {
    var botA = findBot(botAId);
    var botB = findBot(botBId);
    var numericSeed = Math.floor(Number(seed)) >>> 0;
    var orders = generateOrderSequence(numericSeed);
    var playing1 = runPlaying(orders, botA, botB, numericSeed, 1);
    var playing2 = runPlaying(orders, botB, botA, numericSeed, 2);
    var totalA = playing1.scoreA + playing2.scoreB;
    var totalB = playing1.scoreB + playing2.scoreA;
    var log = {
      format: 'botarena-duel-log/v1',
      seed: numericSeed,
      botA: botA.id,
      botB: botB.id,
      seatPriority: SEAT_PRIORITY,
      ordersPerSequence: ORDERS_PER_SEQUENCE,
      startCapacity: START_CAPACITY,
      costPerUnit: COST_PER_UNIT,
      orders: orders,
      playings: [playing1, playing2],
      totals: { A: totalA, B: totalB },
      winner: totalA > totalB ? 'A' : totalB > totalA ? 'B' : 'draw',
      winnerBotId: totalA > totalB ? botA.id : totalB > totalA ? botB.id : null,
      hash: '',
    };
    log.hash = duelLogHash(log);
    return log;
  }

  // All 60 order records of a duel in play order (playing 1, then playing 2).
  function flattenDuelRecords(log) {
    return log.playings[0].records.concat(log.playings[1].records);
  }

  // ---- leaderboard ---------------------------------------------------------------
  // Round-robin of all built-in bots: every pair duels on every seed. Each duel
  // already covers both seat orders (playing 1 + playing 2, seats swapped), so
  // no pair is advantaged by seat priority. League points: 3 win, 1 draw.
  var LEADERBOARD_SEEDS = [101, 202, 303, 404, 505];

  function runLeaderboard(botIds, seeds) {
    var ids = botIds || BUILT_IN_BOTS.map(function (b) { return b.id; });
    var seedList = seeds || LEADERBOARD_SEEDS;
    var rows = {};
    ids.forEach(function (id) {
      rows[id] = {
        botId: id, name: findBot(id).name, duels: 0, wins: 0, draws: 0, losses: 0,
        leaguePoints: 0, totalScore: 0, averageScore: 0,
      };
    });
    var duels = [];
    for (var i = 0; i < ids.length; i++) {
      for (var j = i + 1; j < ids.length; j++) {
        for (var s = 0; s < seedList.length; s++) {
          var log = runDuel(ids[i], ids[j], seedList[s]);
          duels.push({
            botA: ids[i], botB: ids[j], seed: seedList[s],
            totalA: log.totals.A, totalB: log.totals.B, winner: log.winner, hash: log.hash,
          });
          var rowA = rows[ids[i]];
          var rowB = rows[ids[j]];
          rowA.duels++; rowB.duels++;
          rowA.totalScore += log.totals.A;
          rowB.totalScore += log.totals.B;
          if (log.winner === 'A') { rowA.wins++; rowB.losses++; rowA.leaguePoints += 3; }
          else if (log.winner === 'B') { rowB.wins++; rowA.losses++; rowB.leaguePoints += 3; }
          else { rowA.draws++; rowB.draws++; rowA.leaguePoints += 1; rowB.leaguePoints += 1; }
        }
      }
    }
    var table = ids.map(function (id) {
      var row = rows[id];
      row.averageScore = row.duels ? row.totalScore / row.duels : 0;
      return row;
    }).sort(function (a, b) {
      return b.leaguePoints - a.leaguePoints || b.averageScore - a.averageScore || a.name.localeCompare(b.name);
    });
    return { seeds: seedList.slice(), table: table, duels: duels };
  }

  // ---- version comparison ----------------------------------------------------------
  // Version X and version Y against the same opponents on the same seeds.
  // Reports per-opponent aggregates plus every order whose outcome for the
  // versioned bot changed (won/lost/unassigned or profit) between X and Y.
  var COMPARISON_SEEDS = [1, 2, 3, 4, 20261226];

  function focalOutcome(record, focalBotId) {
    if (record.winnerBotId === focalBotId) return { result: 'won', profit: record.profit };
    if (record.winnerBotId) return { result: 'lost', profit: 0 };
    return { result: 'unassigned', profit: 0 };
  }

  function compareBotVersions(versionXId, versionYId, opponentIds, seeds) {
    var seedList = seeds || COMPARISON_SEEDS;
    var perOpponent = [];
    var changedOrders = [];
    var totals = {
      X: { wins: 0, draws: 0, losses: 0, totalScore: 0, duels: 0 },
      Y: { wins: 0, draws: 0, losses: 0, totalScore: 0, duels: 0 },
    };
    opponentIds.forEach(function (opponentId) {
      var agg = {
        opponentId: opponentId, opponentName: findBot(opponentId).name,
        X: { wins: 0, draws: 0, losses: 0, totalScore: 0, duels: 0 },
        Y: { wins: 0, draws: 0, losses: 0, totalScore: 0, duels: 0 },
      };
      seedList.forEach(function (seed) {
        var logX = runDuel(versionXId, opponentId, seed);
        var logY = runDuel(versionYId, opponentId, seed);
        [['X', logX], ['Y', logY]].forEach(function (pair) {
          var side = agg[pair[0]];
          var log = pair[1];
          side.duels++;
          side.totalScore += log.totals.A;
          if (log.winner === 'A') side.wins++;
          else if (log.winner === 'B') side.losses++;
          else side.draws++;
          var t = totals[pair[0]];
          t.duels++; t.totalScore += log.totals.A;
          if (log.winner === 'A') t.wins++;
          else if (log.winner === 'B') t.losses++;
          else t.draws++;
        });
        var recordsX = flattenDuelRecords(logX);
        var recordsY = flattenDuelRecords(logY);
        for (var k = 0; k < recordsX.length; k++) {
          var outX = focalOutcome(recordsX[k], versionXId);
          var outY = focalOutcome(recordsY[k], versionYId);
          if (outX.result !== outY.result || outX.profit !== outY.profit) {
            changedOrders.push({
              opponentId: opponentId,
              opponentName: findBot(opponentId).name,
              seed: seed,
              playing: recordsX[k].playing,
              orderIndex: recordsX[k].index,
              size: recordsX[k].size,
              ceiling: recordsX[k].ceiling,
              cost: recordsX[k].cost,
              xBid: recordsX[k].playing === 1 ? recordsX[k].bidA : recordsX[k].bidB,
              yBid: recordsY[k].playing === 1 ? recordsY[k].bidA : recordsY[k].bidB,
              xResult: outX.result, xProfit: outX.profit,
              yResult: outY.result, yProfit: outY.profit,
            });
          }
        }
      });
      agg.X.averageScore = agg.X.totalScore / agg.X.duels;
      agg.Y.averageScore = agg.Y.totalScore / agg.Y.duels;
      agg.scoreDifference = agg.Y.averageScore - agg.X.averageScore;
      perOpponent.push(agg);
    });
    // Result flips first, then largest profit swing: the orders a developer
    // most wants to inspect when a version changes behaviour.
    changedOrders.sort(function (a, b) {
      var flipA = a.xResult !== a.yResult ? 0 : 1;
      var flipB = b.xResult !== b.yResult ? 0 : 1;
      return flipA - flipB ||
        Math.abs(b.yProfit - b.xProfit) - Math.abs(a.yProfit - a.xProfit) ||
        a.seed - b.seed || a.playing - b.playing || a.orderIndex - b.orderIndex;
    });
    totals.X.averageScore = totals.X.totalScore / totals.X.duels;
    totals.Y.averageScore = totals.Y.totalScore / totals.Y.duels;
    return {
      versionX: versionXId, versionY: versionYId,
      versionXName: findBot(versionXId).name, versionYName: findBot(versionYId).name,
      opponents: opponentIds.slice(), seeds: seedList.slice(),
      perOpponent: perOpponent, totals: totals,
      averageDifference: totals.Y.averageScore - totals.X.averageScore,
      changedOrders: changedOrders,
    };
  }

  // ---- duel log export / import ------------------------------------------------------

  function exportDuelLogJson(log) {
    return JSON.stringify(log, null, 2);
  }

  // Parse and verify an exported duel log: shape, 30 orders, two playings of
  // 30 records, and the embedded hash must match the recomputed hash.
  function importDuelLogJson(text) {
    var log = JSON.parse(text);
    if (!log || log.format !== 'botarena-duel-log/v1') {
      throw new Error('Not a botarena-duel-log/v1 document.');
    }
    if (!Array.isArray(log.orders) || log.orders.length !== ORDERS_PER_SEQUENCE) {
      throw new Error('Duel log must contain exactly ' + ORDERS_PER_SEQUENCE + ' orders.');
    }
    if (!Array.isArray(log.playings) || log.playings.length !== 2 ||
        log.playings.some(function (p) { return !Array.isArray(p.records) || p.records.length !== ORDERS_PER_SEQUENCE; })) {
      throw new Error('Duel log must contain two playings of ' + ORDERS_PER_SEQUENCE + ' records.');
    }
    var recomputed = duelLogHash(log);
    if (log.hash !== recomputed) {
      throw new Error('Hash mismatch: log says ' + log.hash + ', recomputed ' + recomputed + '.');
    }
    return log;
  }

  var BotArenaCore = {
    ORDERS_PER_SEQUENCE: ORDERS_PER_SEQUENCE,
    START_CAPACITY: START_CAPACITY,
    COST_PER_UNIT: COST_PER_UNIT,
    SEAT_PRIORITY: SEAT_PRIORITY,
    LEADERBOARD_SEEDS: LEADERBOARD_SEEDS,
    COMPARISON_SEEDS: COMPARISON_SEEDS,
    BUILT_IN_BOTS: BUILT_IN_BOTS,
    createSeededRandom: createSeededRandom,
    generateOrderSequence: generateOrderSequence,
    fnv1aHash: fnv1aHash,
    deriveBotSeed: deriveBotSeed,
    findBot: findBot,
    bidInvalidReason: bidInvalidReason,
    runPlaying: runPlaying,
    runDuel: runDuel,
    flattenDuelRecords: flattenDuelRecords,
    duelLogHash: duelLogHash,
    runLeaderboard: runLeaderboard,
    compareBotVersions: compareBotVersions,
    exportDuelLogJson: exportDuelLogJson,
    importDuelLogJson: importDuelLogJson,
    // Individual bid functions, named for the developer page / source outline.
    sprintBid: sprintBid,
    margeBid: margeBid,
    taktikBid: taktikBid,
    taktikV2Bid: taktikV2Bid,
    createZufallFixBidder: createZufallFixBidder,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BotArenaCore;
  }
  global.BotArenaCore = BotArenaCore;
})(typeof window !== 'undefined' ? window : globalThis);
