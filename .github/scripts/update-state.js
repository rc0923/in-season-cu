#!/usr/bin/env node
/**
 * .github/scripts/update-state.js
 *
 * Checks the NHL API for the champion's most recent completed game.
 * If a new final game is found, updates state.json:
 *   - Adds the game to the log
 *   - Updates the champion (if they lost, the winner takes over)
 *   - Updates days, wins, losses, reigns, streak for all relevant teams
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

// Both overridable so the test suite can run this against a scratch state file
// and a mock schedule server. Production sets neither.
const STATE_PATH = process.env.ISC_STATE_PATH ?? path.join(__dirname, '../../state.json');
const NHL_BASE = process.env.ISC_NHL_BASE ?? 'https://api-web.nhle.com/v1';

// ── helpers ──────────────────────────────────────────────────────────────────

function get(url) {
  const client = url.startsWith('http:') ? http : https;
  return new Promise((resolve, reject) => {
    client.get(url, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`JSON parse failed for ${url}: ${e.message}`)); }
      });
    }).on('error', reject)
      .setTimeout(10000, function () { this.destroy(new Error('timeout')); });
  });
}

function today() {
  // Allow overriding the date via CLI arg: node update-state.js 2026-04-09
  const arg = process.argv[2];
  if (arg && /^\d{4}-\d{2}-\d{2}$/.test(arg)) return arg;
  // Use Eastern Time — NHL games are scheduled on ET dates
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function daysBetween(fromDate, toDate) {
  const from = new Date(fromDate + 'T00:00:00Z');
  const to = new Date(toDate + 'T00:00:00Z');
  return Math.max(0, Math.round((to - from) / (1000 * 60 * 60 * 24)));
}

function ownerOf(state, abbr) {
  return state.players.find(p => p.teams.some(t => t.abbr === abbr)) ?? null;
}

function teamStatOf(player, abbr) {
  return player.teams.find(t => t.abbr === abbr) ?? null;
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  const champion = state.champion;
  const alreadyLogged = new Set(state.gameLog.map(g => String(g.num)));

  console.log(`Current champion: ${champion}`);
  console.log(`Checking schedule for today: ${today()}`);

  // ── Daily calendar-day tick ───────────────────────────────────────────────
  // Increment the champion's days for every calendar day since the last tick,
  // but only during the active season (not after seasonOver).
  const lastTick = state.lastDayTick ?? state.lastUpdated;
  const dayDelta = daysBetween(lastTick, today());
  if (dayDelta > 0 && !state.seasonOver) {
    console.log(`Ticking ${dayDelta} calendar day(s) for ${champion} (${lastTick} → ${today()})`);
    const tickOwner = ownerOf(state, champion);
    if (tickOwner) {
      const tickTeamStat = teamStatOf(tickOwner, champion);
      if (tickTeamStat) tickTeamStat.days += dayDelta;
      tickOwner.days += dayDelta;
    }
    state.lastDayTick = today();
  }

  // ── Season-end check (runs regardless of whether a game was found) ────────
  if (state.seasonEndDate && today() >= state.seasonEndDate && !state.seasonOver) {
    state.seasonOver = true;
    state.lastUpdated = today();
    console.log(`Season end date ${state.seasonEndDate} reached — marking seasonOver: true`);
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    console.log('state.json updated (season over).');
    process.exit(0);
  }

  if (state.seasonOver) {
    console.log('Season is over — skipping game fetch.');
    process.exit(0);
  }

  // Fetch today's schedule
  let schedule;
  try {
    schedule = await get(`${NHL_BASE}/schedule/${today()}`);
  } catch (e) {
    console.error('Failed to fetch schedule:', e.message);
    process.exit(0); // exit cleanly — don't crash the action
  }

  // Keep each game's own date: the cup changes hands on the day the game is
  // played, which is not necessarily the day the result is first seen.
  const games = schedule?.gameWeek?.flatMap(w => (w.games ?? []).map(g => ({ ...g, date: w.date }))) ?? [];
  console.log(`Found ${games.length} games on schedule today`);

  // Find a FINAL game featuring the champion
  // gameType 2 is the regular season. 1 is preseason and 3 is playoffs — neither
  // counts as a title defense, and the schedule endpoint serves all three identically.
  // Only games on the date being run: the schedule covers a week ahead, and a
  // game from later in it must wait until the days before it are credited.
  // catch-up.js runs every date in turn.
  const champGame = games.find(g => {
    const teams = [g.awayTeam?.abbrev, g.homeTeam?.abbrev];
    const isFinal = ['OFF', 'FINAL'].includes(g.gameState);
    const isRegularSeason = g.gameType === 2;
    return g.date === today() && teams.includes(champion) && isFinal && isRegularSeason;
  });

  if (!champGame) {
    console.log(`No final game found for ${champion} today.`);
    if (dayDelta > 0) {
      fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
      console.log(`state.json updated with ${dayDelta} calendar day(s).`);
    }
    process.exit(0);
  }

  const gameId = String(champGame.id);
  const gameDate = champGame.date ?? today();

  // Check if we already logged this game (by NHL game id stored in a field)
  const alreadyLoggedById = state.gameLog.some(g => g.nhlGameId === gameId);
  if (alreadyLoggedById) {
    console.log(`Game ${gameId} already logged.`);
    if (dayDelta > 0) {
      fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
      console.log(`state.json updated with ${dayDelta} calendar day(s).`);
    }
    process.exit(0);
  }

  const away = champGame.awayTeam;
  const home = champGame.homeTeam;
  const awayScore = away.score ?? 0;
  const homeScore = home.score ?? 0;

  console.log(`Final game found: ${away.abbrev} ${awayScore} @ ${home.abbrev} ${homeScore}`);

  // Determine winner and loser
  const champIsHome = home.abbrev === champion;
  const champScore = champIsHome ? homeScore : awayScore;
  const oppScore = champIsHome ? awayScore : homeScore;
  const oppAbbr = champIsHome ? away.abbrev : home.abbrev;
  const champWon = champScore > oppScore;

  console.log(`Champion (${champion}) ${champWon ? 'WON' : 'LOST'} ${champScore}-${oppScore} vs ${oppAbbr}`);

  // ── Update state ──────────────────────────────────────────────────────────

  const nextGameNum = Math.max(...state.gameLog.map(g => g.num), 0) + 1;

  // Add game to log
  state.gameLog.push({
    num: nextGameNum,
    date: gameDate,
    visitor: away.abbrev,
    home: home.abbrev,
    score: `${awayScore}-${homeScore}`,
    nhlGameId: gameId
  });

  // Every cup game counts once each way: a win for whoever won it and a loss
  // for whoever lost it — whether that is a defence, a successful challenge
  // (the challenger's win), or a failed one (the challenger's loss).
  const oppOwner = ownerOf(state, oppAbbr);
  const oppTeamStat = oppOwner ? teamStatOf(oppOwner, oppAbbr) : null;
  if (oppTeamStat) {
    if (champWon) { oppTeamStat.losses += 1; oppOwner.losses += 1; }
    else          { oppTeamStat.wins += 1;   oppOwner.wins += 1; }
  }

  // Update champion team's owner stats
  const champOwner = ownerOf(state, champion);
  const champTeamStat = champOwner ? teamStatOf(champOwner, champion) : null;
  if (champOwner) {
    if (champTeamStat) {
      if (champWon) {
        champTeamStat.wins += 1;
        champOwner.wins += 1;
        // streak is tracked on the team level as current streak
        // longestStreak is the record
        champTeamStat.currentStreak = (champTeamStat.currentStreak ?? 0) + 1;
        if (champTeamStat.currentStreak > champTeamStat.longestStreak) {
          champTeamStat.longestStreak = champTeamStat.currentStreak;
          if (champTeamStat.longestStreak > champOwner.streak) {
            champOwner.streak = champTeamStat.longestStreak;
          }
        }
      } else {
        champTeamStat.losses += 1;
        champOwner.losses += 1;
        champTeamStat.currentStreak = 0;
      }
    }
  }

  // If champion lost — transfer cup to winner
  if (!champWon) {
    const newChampion = oppAbbr;
    console.log(`Cup transfers to ${newChampion}`);

    state.champion = newChampion;

    const newOwner = ownerOf(state, newChampion);
    if (newOwner) {
      const newTeamStat = teamStatOf(newOwner, newChampion);
      if (newTeamStat) {
        newTeamStat.reigns += 1;
        newTeamStat.currentStreak = 1;
        newOwner.reigns += 1;

        // The new holder owns the cup from the game's date. If the result came
        // in after the daily tick already credited those days to the outgoing
        // holder (a late West Coast finish, say), move them across.
        const misattributed = Math.min(
          daysBetween(gameDate, state.lastDayTick ?? gameDate),
          champTeamStat?.days ?? 0,
        );
        if (misattributed > 0 && champTeamStat) {
          console.log(`Moving ${misattributed} day(s) from ${champion} to ${newChampion} (cup changed hands ${gameDate})`);
          champTeamStat.days -= misattributed;
          champOwner.days -= misattributed;
          newTeamStat.days += misattributed;
          newOwner.days += misattributed;
        }
      }
    }
  } else {
    // Champion defended — increment reigns only on first win of a new reign
    // (reigns already counted on transfer, so nothing extra here)
  }

  state.lastUpdated = today();

  if (state.seasonEndDate && today() >= state.seasonEndDate) {
    state.seasonOver = true;
    console.log(`Season end date ${state.seasonEndDate} reached — marking seasonOver: true`);
  }

  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  console.log(`state.json updated. New champion: ${state.champion}`);
}

main().catch(e => {
  console.error('Updater error:', e);
  process.exit(1);
});