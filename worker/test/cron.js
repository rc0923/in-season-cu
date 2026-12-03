/**
 * The isc-cron worker (src/cron.js) under `wrangler dev --test-scheduled`,
 * pointed at a mock GitHub API. Fires the Cron Trigger and checks that the
 * worker sends exactly the workflow_dispatch request GitHub expects, and that
 * a refused dispatch surfaces as an error rather than passing silently.
 */
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const WORKER_DIR = path.resolve(__dirname, '..');
const TOKEN = 'test-token-not-a-real-secret';

let failures = 0;
const check = (label, ok, detail) => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
};

const freePort = () => new Promise(res => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

(async () => {
  // Mock GitHub: records each request and answers with the status in `reply`.
  const seen = [];
  let reply = 204;
  const github = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(reply, { 'Content-Type': 'application/json' });
      res.end(reply === 204 ? '' : '{"message":"Bad credentials"}');
    });
  });
  await new Promise(r => github.listen(0, '127.0.0.1', r));

  const port = await freePort();
  const dev = spawn('npx', ['wrangler', 'dev', '-c', 'cron.jsonc', '--test-scheduled', '--local',
    '--port', String(port),
    '--var', `GITHUB_API:http://127.0.0.1:${github.address().port}`,
    '--var', `GITHUB_TOKEN:${TOKEN}`],
    { cwd: WORKER_DIR, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let devLog = '';
  dev.stdout.on('data', d => devLog += d);
  dev.stderr.on('data', d => devLog += d);
  const stop = () => { try { process.kill(-dev.pid, 'SIGKILL'); } catch {} github.close(); };

  const fire = () => fetch(`http://127.0.0.1:${port}/__scheduled?cron=17+4,7,10,13,16,19+*+*+*`);

  try {
    const end = Date.now() + 60000;
    for (;;) {
      try { await fetch(`http://127.0.0.1:${port}/`); break; } catch {}
      if (Date.now() > end) throw new Error('wrangler dev did not start\n' + devLog);
      await new Promise(r => setTimeout(r, 250));
    }

    console.log('\nDISPATCH');
    const ok = await fire();
    check('scheduled handler succeeds', ok.status === 200, `${ok.status}`);
    const r = seen[0] ?? {};
    check('exactly one request to GitHub', seen.length === 1, `${seen.length}`);
    check('POST to the workflow dispatch endpoint',
      r.method === 'POST' && r.url === '/repos/rc0923/in-season-cu/actions/workflows/update-cup.yml/dispatches',
      `${r.method} ${r.url}`);
    check('bearer token from the secret', r.headers?.authorization === `Bearer ${TOKEN}`);
    check('GitHub API headers', r.headers?.accept === 'application/vnd.github+json'
      && r.headers?.['x-github-api-version'] === '2022-11-28' && !!r.headers?.['user-agent']);
    let body = null; try { body = JSON.parse(r.body); } catch {}
    check('runs on main', body?.ref === 'main', r.body);

    console.log('\nREFUSED');
    reply = 401;
    const bad = await fire();
    check('a refused dispatch fails the trigger', bad.status === 500, `${bad.status}`);
    await new Promise(r => setTimeout(r, 300));
    check('the error names GitHub\'s answer', /dispatch failed: 401/.test(devLog));
  } finally {
    stop();
  }

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
