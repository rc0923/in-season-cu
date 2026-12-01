#!/usr/bin/env node
/**
 * .github/scripts/catch-up.js
 *
 * Runs update-state.js once for every date from the day after the last logged
 * cup game through today (ET), oldest first.
 *
 * The updater only sees a game while the schedule it fetches still starts on
 * or before that game's date, so a game must be picked up by a run on or soon
 * after its own date. GitHub delays scheduled workflows by hours and sometimes
 * drops them; walking forward from the last logged game means a late or
 * missing run can never lose a game or a cup change.
 *
 *   node catch-up.js              catch up through today in Eastern time
 *   node catch-up.js 2026-12-01   catch up through the given date
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const STATE_PATH = process.env.ISC_STATE_PATH ?? path.join(__dirname, '../../state.json');
const UPDATER = path.join(__dirname, 'update-state.js');
const MAX_DAYS = 30;   // a long break between cup games is ~10 days

function addDays(date, n) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const arg = process.argv[2];
const end = arg && /^\d{4}-\d{2}-\d{2}$/.test(arg)
  ? arg
  : new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
const lastGame = state.gameLog.at(-1)?.date;
// Before the first cup game, start from the date the draft export set;
// lastUpdated only moves when a game is logged.
let start = lastGame ? addDays(lastGame, 1) : (state.lastUpdated ?? end);
if (start > end) start = end;          // always run for today, for the day tick
if (start < addDays(end, -MAX_DAYS)) start = addDays(end, -MAX_DAYS);

for (let date = start; date <= end; date = addDays(date, 1)) {
  console.log(`\n── ${date} ──`);
  const r = spawnSync(process.execPath, [UPDATER, date], { stdio: 'inherit', env: process.env });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
