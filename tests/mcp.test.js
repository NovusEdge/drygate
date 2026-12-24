// Runs hooks/mcp.js as Claude Code does, a subprocess speaking MCP over stdio,
// with a fake jscpd that records when and where each server runs.

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LAUNCHER = path.join(__dirname, '..', 'hooks', 'mcp.js');
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drygate-mcp-')));
after(() => fs.rmSync(work, { recursive: true, force: true }));
const temp = (name) => fs.mkdtempSync(path.join(work, `${name}-`));

// A request can ask for a late reply with params.delay. Unlike the real jscpd,
// the fake drops unanswered requests when its stdin closes, so stopping it too
// early loses a reply.
const FAKE = path.join(temp('fake'), 'jscpd');
fs.writeFileSync(
  FAKE,
  `#!/usr/bin/env node
const fs = require('fs');
const log = (event) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ event, pid: process.pid, cwd: process.cwd() }) + '\\n');
log('start');
const configAt = process.argv.indexOf('-c') + 1;
const config = configAt ? JSON.parse(fs.readFileSync(process.argv[configAt], 'utf8')) : {};
const received = [];
let rest = '';
process.stdin.on('data', (chunk) => {
  const lines = (rest + chunk).split('\\n');
  rest = lines.pop();
  for (const { id, method, params } of lines.map((l) => JSON.parse(l))) {
    received.push(method);
    if (params?.name === 'crash') process.exit(3);
    if (id === undefined) continue;
    const result = { pid: process.pid, cwd: process.cwd(), ignore: config.ignore, received: [...received], echo: params?.text };
    setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id, result })), params?.delay ?? 0);
  }
});
process.stdin.on('end', () => { log('stop'); process.exit(0); });
`,
  { mode: 0o755 },
);

function gitRepo() {
  const dir = temp('repo');
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return { dir, git };
}

async function until(what, check) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function launch(t, dir, { data = temp('data'), idleMs } = {}) {
  const log = path.join(temp('log'), 'servers.jsonl');
  fs.writeFileSync(log, '');
  const launcher = spawn('node', [LAUNCHER, dir], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CLAUDE_PLUGIN_DATA: data, DRYGATE_JSCPD: FAKE, FAKE_LOG: log, DRYGATE_MCP_IDLE_MS: idleMs ?? '' },
  });
  t.after(() => launcher.kill());
  const exited = new Promise((resolve) => launcher.on('close', resolve));
  const replies = [];
  let rest = '';
  launcher.stdout.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    replies.push(...lines.map((l) => JSON.parse(l)));
  });
  const send = (...messages) =>
    launcher.stdin.write(messages.map((m) => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join(''));
  const events = (event) => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === event);
  return {
    launcher,
    exited,
    replies,
    send,
    ask: async (message) => {
      send(message);
      await until(`the reply to request ${message.id}`, () => replies.some((r) => r.id === message.id));
      return replies.find((r) => r.id === message.id).result;
    },
    started: () => events('start'),
    startedIn: () => events('start').map((e) => e.cwd),
    stopped: () => events('stop').map((e) => e.pid),
    configs: () => fs.readdirSync(data).filter((f) => f.startsWith('mcp-')),
    close: () => {
      launcher.stdin.end();
      return exited;
    },
  };
}

const INITIALIZE = { id: 0, method: 'initialize', params: {} };
const INITIALIZED = { method: 'notifications/initialized' };
const call = (id, params = {}) => ({ id, method: 'tools/call', params });

test('the repository is scanned at the first tool call, not at session start', async (t) => {
  const { dir, git } = gitRepo();
  const client = launch(t, dir);
  await client.ask(INITIALIZE);
  client.send(INITIALIZED);
  await client.ask({ id: 1, method: 'tools/list' });
  assert.ok(!client.startedIn().includes(dir));

  git('worktree', 'add', '-q', 'wt');
  const result = await client.ask(call(2));
  assert.equal(result.cwd, dir);
  assert.deepEqual(result.received, ['initialize', 'notifications/initialized', 'tools/call']);
  assert.ok(result.ignore.includes('wt/**'), 'a worktree added before the first call is skipped');
  assert.deepEqual(client.replies.map((r) => r.id), [0, 1, 2]);

  assert.equal(await client.close(), 0);
  assert.deepEqual(client.configs(), []);
});

test('requests sent while the server is replaced are answered once, in order', async (t) => {
  const { dir } = gitRepo();
  const client = launch(t, dir);
  client.send(
    INITIALIZE,
    INITIALIZED,
    { id: 1, method: 'tools/list', params: { delay: 200 } },
    call(2, { text: 'a\u2028b' }),
    { id: 3, method: 'tools/list' },
    call('2'),
  );
  await until('five replies', () => client.replies.length >= 5);
  assert.equal(await client.close(), 0);
  assert.deepEqual(client.replies.map((r) => r.id), [0, 1, 2, 3, '2']);
  assert.equal(client.replies[2].result.echo, 'a\u2028b');
  assert.deepEqual(client.replies[4].result.received, [
    'initialize', 'notifications/initialized', 'tools/call', 'tools/list', 'tools/call',
  ]);
});

test('an idle scan is dropped, never during a call, and the next call scans again', async (t) => {
  const { dir } = gitRepo();
  const client = launch(t, dir, { idleMs: 150 });
  await client.ask(INITIALIZE);
  client.send(INITIALIZED);
  const first = await client.ask(call(1, { delay: 600 }));
  await until('the idle stop', () => client.stopped().includes(first.pid));
  const second = await client.ask(call(2));
  assert.equal(second.cwd, dir);
  assert.notEqual(second.pid, first.pid);
  assert.deepEqual(second.received, ['initialize', 'notifications/initialized', 'tools/call']);
  assert.deepEqual(client.replies.map((r) => r.id), [0, 1, 2]);
});

test('a cancelled call that never gets a reply does not hold off the idle stop', async (t) => {
  const { dir } = gitRepo();
  const client = launch(t, dir, { idleMs: 150 });
  client.send(INITIALIZE, INITIALIZED, call(1, { delay: 60_000 }), { method: 'notifications/cancelled', params: { requestId: 1 } });
  // The server in the repository is the one that got the cancelled call.
  await until('the scan to start', () => client.started().some((e) => e.cwd === dir));
  const { pid } = client.started().find((e) => e.cwd === dir);
  await until('the idle stop', () => client.stopped().includes(pid));
});

test('outside a git repository calls are answered without scanning the directory', async (t) => {
  const dir = temp('plain');
  const client = launch(t, dir);
  await client.ask(INITIALIZE);
  client.send(INITIALIZED);
  await client.ask(call(1));
  assert.ok(!client.startedIn().includes(dir));
});

test('a server that dies takes the launcher down with its exit code', async (t) => {
  const client = launch(t, gitRepo().dir);
  client.send(INITIALIZE, INITIALIZED, call(1, { name: 'crash' }));
  assert.equal(await client.exited, 3);
  assert.deepEqual(client.configs(), []);
});

test('a hangup stops the server and removes the config file', async (t) => {
  const client = launch(t, gitRepo().dir);
  const { pid } = await client.ask(call(1));
  assert.equal(client.configs().length, 1);
  client.launcher.kill('SIGHUP');
  await client.exited;
  assert.deepEqual(client.configs(), []);
  await until('the server to be gone', () => {
    try {
      return !process.kill(pid, 0);
    } catch {
      return true;
    }
  });
});

test('config files of dead launchers are removed at startup and live ones kept', async (t) => {
  const data = temp('data');
  const dead = `mcp-${spawnSync('node', ['-e', '']).pid}.json`;
  // Signalling pid 1 fails with EPERM for anyone but root, yet it runs.
  const live = [`mcp-${process.pid}.json`, 'mcp-1.json'];
  for (const name of [dead, ...live]) fs.writeFileSync(path.join(data, name), '{}');
  const client = launch(t, gitRepo().dir, { data });
  await client.ask(INITIALIZE);
  assert.ok(!client.configs().includes(dead));
  for (const name of live) assert.ok(client.configs().includes(name), name);
});
