#!/usr/bin/env node
// Serves jscpd's MCP server for the git repository of the project directory in
// argv[2], as a stdio proxy that decides when jscpd runs and where.
//
// jscpd --mcp scans its directory at startup and holds the scan until it exits,
// whether or not a tool is ever called. A jscpd in an empty directory answers
// the handshake and the tool listing the same way, so one of those serves the
// client until the first tools/call, which replaces it with one in the
// repository. Outside a repository the calls go to the empty directory too, and
// find no clones: a session opened in a home directory must not scan all of it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const jscpd = require('./jscpd');

// How long an unused jscpd is kept. A longer time holds the scan's memory for
// longer (57 MB for 257 files, 443 MB seen on a large repo); a shorter one makes
// more calls wait for a new scan (about a second for those 257 files). The
// variable is for the tests.
const IDLE_MS = Number(process.env.DRYGATE_MCP_IDLE_MS) || 5 * 60 * 1000;

const windows = process.platform === 'win32';
const emptyDir = path.join(os.tmpdir(), 'drygate-empty');
const root = jscpd.gitRoot(process.argv[2] || process.env.CLAUDE_PROJECT_DIR || process.cwd());
const scanDir = root || emptyDir;
const configFile = path.join(jscpd.dataDir(), `mcp-${process.pid}.json`);

let server = null;
let serverDir = null;
let idleTimer = null;
let clientClosed = false;
const queue = []; // client lines not yet sent to a server
const inFlight = new Map(); // request id -> whether it is a tools/call

// The client's own handshake, sent again to every later server. The client has
// had its reply already, so the reply to a replay must not reach it.
let initializeLine = null;
let initializeId = null;
let initializedLine = null;
let replaying = false;

// A launcher ended by SIGKILL cannot remove its own config file.
function removeStaleConfigs() {
  for (const name of fs.readdirSync(jscpd.dataDir())) {
    const pid = /^mcp-(\d+)\.json$/.exec(name)?.[1];
    if (!pid) continue;
    try {
      process.kill(Number(pid), 0);
    } catch (e) {
      // EPERM means the process exists and belongs to another user.
      if (e.code === 'ESRCH') fs.rmSync(path.join(jscpd.dataDir(), name), { force: true });
    }
  }
}

// Not readline: it also splits on U+2028, which JSON allows inside a string.
function eachLine(stream, onLine) {
  let partial = [];
  stream.on('data', (chunk) => {
    let start = 0;
    for (let end; (end = chunk.indexOf('\n', start)) !== -1; start = end + 1) {
      const line = Buffer.concat([...partial, chunk.subarray(start, end + 1)]);
      partial = [];
      onLine(line);
    }
    if (start < chunk.length) partial.push(chunk.subarray(start));
  });
  stream.on('end', () => partial.length && onLine(Buffer.concat([...partial, Buffer.from('\n')])));
}

// A line can hold a batch. One that is not JSON yields nothing here and still
// goes to jscpd, which answers it with a parse error.
function messagesIn(line) {
  try {
    return [].concat(JSON.parse(line)).filter((m) => m && typeof m === 'object');
  } catch {
    return [];
  }
}

function exit(code) {
  process.stdout.write('', () => process.exit(code));
}

function startServer(dir) {
  // The one in the empty directory needs the config too: the handshake names the
  // clone kinds it sets. Written for each server because it lists the worktrees
  // to skip, and the session may have added some.
  let args = ['--mcp', '.', ...(root ? jscpd.config(root, configFile) : [])];

  // Before the first snapshot has installed jscpd, npx fetches it. Installing
  // here instead would hold the server past Claude Code's MCP startup timeout.
  let cmd = jscpd.command({ allowInstall: false });
  if (!cmd) {
    cmd = 'npx';
    args = ['--yes', `jscpd@${jscpd.VERSION}`, ...args];
  }

  // detached gives it a process group to signal: the npm jscpd is a node wrapper
  // that does not pass signals on to the binary it runs.
  const started = spawn(jscpd.quote(cmd), args.map(jscpd.quote), {
    cwd: dir,
    stdio: ['pipe', 'pipe', 'inherit'],
    shell: windows,
    windowsHide: true,
    detached: !windows,
  });
  started.on('error', (e) => {
    process.stderr.write(`drygate: could not start jscpd's MCP server: ${e.message}\n`);
    process.exit(1);
  });
  // 'close', not 'exit': at 'exit' its last replies may still be in the pipe.
  started.on('close', (code, signal) => {
    if (started === server) exit(signal ? 1 : code);
  });
  // A write to a server that just died fails here; 'close' handles the death.
  started.stdin.on('error', () => {});
  eachLine(started.stdout, onServerLine);

  server = started;
  serverDir = dir;
  replaying = initializeLine !== null;
  if (replaying) server.stdin.write(initializeLine);
  restartIdleTimer();
}

// jscpd exits when its stdin closes.
function stopServer() {
  clearTimeout(idleTimer);
  server.stdin.end();
  server = null;
}

function restartIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (inFlight.size || queue.length) restartIdleTimer();
    else stopServer();
  }, IDLE_MS);
}

function sendQueued() {
  while (queue.length && !replaying) {
    const line = queue[0];
    const messages = messagesIn(line);
    const isCall = messages.some((m) => m.method === 'tools/call');
    if (server && isCall && serverDir !== scanDir) {
      if (inFlight.size) return;
      stopServer();
    }
    if (!server) {
      startServer(isCall ? scanDir : emptyDir);
      continue;
    }
    queue.shift();
    for (const m of messages) {
      if (m.method === 'initialize') [initializeLine, initializeId] = [line, m.id];
      if (m.method === 'notifications/initialized') initializedLine = line;
      if (m.method && m.id != null) inFlight.set(m.id, m.method === 'tools/call');
      // MCP lets a server send no reply to a cancelled request. jscpd 5.4.2
      // still replies, but an id left here would hold off the idle stop for
      // the rest of the session.
      if (m.method === 'notifications/cancelled') inFlight.delete(m.params?.requestId);
    }
    server.stdin.write(line);
  }
  if (clientClosed && !queue.length) {
    if (server) server.stdin.end();
    else exit(0);
  }
}

function onServerLine(line) {
  const replies = messagesIn(line).filter((m) => !m.method);
  if (replaying && replies.some((m) => m.id === initializeId)) {
    replaying = false;
    if (initializedLine) server.stdin.write(initializedLine);
  } else {
    process.stdout.write(line);
    for (const { id } of replies) {
      if (inFlight.get(id)) restartIdleTimer();
      inFlight.delete(id);
    }
  }
  sendQueued();
}

fs.mkdirSync(emptyDir, { recursive: true });
fs.mkdirSync(jscpd.dataDir(), { recursive: true });
removeStaleConfigs();
process.on('exit', () => fs.rmSync(configFile, { force: true }));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    try {
      if (server) process.kill(windows ? server.pid : -server.pid, sig);
    } catch {
      // It has already exited.
    }
    process.exit(1);
  });
}

eachLine(process.stdin, (line) => {
  queue.push(line);
  sendQueued();
});
process.stdin.on('end', () => {
  clientClosed = true;
  sendQueued();
});
