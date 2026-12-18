// Real extension + helper + tmux + poller; Pi registration and UI/message sinks are mocked.
// Covers process.env.PI_TMUX_SESSION lifecycle and non-bash launch tool_result handling (e.g. codemode REPL).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import extension from '../src/index.ts';
import { computeTmuxSessionName } from '../src/context.ts';
import { isolatedTmux, quote, repo } from './helpers/isolated-tmux.mjs';

const exec = promisify(execFile);
const fixture = await isolatedTmux();
const cwd = join(fixture.root, 'project');
const agentDir = join(fixture.root, 'agent');
await mkdir(cwd);
await mkdir(agentDir);

const ENV_KEYS = ['PATH', 'TMUX', 'TMUX_PANE', 'PI_CODING_AGENT_DIR', 'PI_TMUX_SESSION', 'PI_TMUX_NOTIFICATION_DELIVERY', 'PI_TMUX_AUTO_BG_SECONDS'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.PATH = fixture.env.PATH;
process.env.PI_CODING_AGENT_DIR = agentDir;
for (const key of ['TMUX', 'TMUX_PANE', 'PI_TMUX_SESSION', 'PI_TMUX_NOTIFICATION_DELIVERY', 'PI_TMUX_AUTO_BG_SECONDS']) {
  delete process.env[key];
}

let handlers;
const sent = [];
const statuses = [];
const api = {
  events: { on: () => () => {} },
  on: (name, handler) => handlers.set(name, handler),
  registerShortcut() {},
  registerCommand() {},
  sendMessage: (message, options) => sent.push({ message, options }),
};
const makeCtx = (sessionId) => ({
  cwd,
  mode: 'rpc',
  hasUI: false,
  isIdle: () => true,
  isProjectTrusted: () => true,
  sessionManager: { getSessionId: () => sessionId, getSessionName: () => undefined, getEntries: () => [], getBranch: () => [] },
  ui: { setWidget() {}, setStatus: (_key, value) => statuses.push(value), notify() {} },
});
const runtime = globalThis.__pi_tmux_task_runtime__;
const helper = join(repo, 'skills/tmux-task-manager/tmux-task-run.sh');
const registerExt = () => {
  handlers = new Map();
  extension(api);
};

async function waitDead(name) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const snapshot = await runtime.activePoller.refreshNow();
    const task = snapshot.tasks.find((task) => task.windowName === name);
    if (task?.dead) return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`task ${name} did not exit`);
}

try {
  // 1. Fresh process (no pre-existing PI_TMUX_SESSION): set on session_start, inherited by child processes (e.g. REPL), cleared on shutdown.
  const ctxA = makeCtx('repl-sess-a');
  const sessionA = computeTmuxSessionName(cwd, 'repl-sess-a');
  registerExt();
  await handlers.get('session_start')({ reason: 'startup' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, sessionA);
  await runtime.activePoller.refreshNow();

  // Launch two tasks via a child process inheriting process.env directly (no manual PI_TMUX_SESSION injection).
  const gate1 = join(fixture.root, 'gate-1');
  const gate2 = join(fixture.root, 'gate-2');
  const { stdout: out1 } = await exec('bash', ['-c', `${quote(helper)} repl-one -- ${quote(fixture.gateCommand(gate1))}`], { env: process.env, cwd });
  const { stdout: out2 } = await exec('bash', ['-c', `${quote(helper)} repl-two -- ${quote(fixture.gateCommand(gate2))}`], { env: process.env, cwd });

  // Non-launch tools (e.g. read) must not trigger optimistic registration.
  const snapshotBeforeRead = runtime.sessions.get('repl-sess-a').previousSnapshot;
  await handlers.get('tool_result')({ toolName: 'read', isError: false, content: [{ type: 'text', text: out1 }] }, ctxA);
  assert.equal(runtime.sessions.get('repl-sess-a').previousSnapshot, snapshotBeforeRead, 'read tool_result must be ignored');

  // A single codemode tool_result carrying two launched tasks registers both immediately.
  await handlers.get('tool_result')({
    toolName: 'codemode',
    isError: false,
    content: [{ type: 'text', text: `started both:\n${out1}\n${out2}` }],
  }, ctxA);
  const registered = runtime.sessions.get('repl-sess-a').previousSnapshot.tasks.map((t) => t.windowName).sort();
  assert.deepEqual(registered, ['repl-one', 'repl-two']);
  assert.equal(statuses.at(-1), 'tmux: 2 unknown');

  await writeFile(gate1, 'go');
  await writeFile(gate2, 'go');
  await waitDead('repl-one');
  await waitDead('repl-two');
  const exitedNames = sent.flatMap(({ message }) => message.details.events)
    .filter((e) => e.type === 'exited')
    .map((e) => e.task.windowName)
    .sort();
  assert.deepEqual(exitedNames, ['repl-one', 'repl-two']);

  // Rerun via codemode updates live state without duplicate exits.
  const gateRerun = join(fixture.root, 'gate-rerun');
  const { stdout: outRerun } = await exec('bash', ['-c', `${quote(helper)} repl-one -- ${quote(fixture.gateCommand(gateRerun))}`], { env: process.env, cwd });
  await handlers.get('tool_result')({ toolName: 'codemode', isError: false, content: [{ type: 'text', text: outRerun }] }, ctxA);
  assert.match(statuses.at(-1), /1 running/);
  await writeFile(gateRerun, 'go');
  await waitDead('repl-one');
  console.log('[PASS] process.env.PI_TMUX_SESSION inherited by child processes and codemode tool_result handled');

  // 2. Session switch without intermediate shutdown: stale shutdown must not wipe active session env.
  const ctxB = makeCtx('repl-sess-b');
  const sessionB = computeTmuxSessionName(cwd, 'repl-sess-b');
  await handlers.get('session_start')({ reason: 'new' }, ctxB);
  assert.equal(process.env.PI_TMUX_SESSION, sessionB);
  await handlers.get('session_shutdown')({ reason: 'new' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, sessionB, 'shutting down superseded session must not clear active session env');
  await handlers.get('session_shutdown')({ reason: 'quit' }, ctxB);
  assert.equal(Object.hasOwn(process.env, 'PI_TMUX_SESSION'), false, 'quit removes extension-applied PI_TMUX_SESSION');

  // 3. Pre-existing external PI_TMUX_SESSION is restored across reload and quit.
  process.env.PI_TMUX_SESSION = 'external-outer-session';
  registerExt();
  await handlers.get('session_start')({ reason: 'startup' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, sessionA);
  await handlers.get('session_shutdown')({ reason: 'reload' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, 'external-outer-session');
  registerExt();
  await handlers.get('session_start')({ reason: 'reload' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, sessionA);
  await handlers.get('session_shutdown')({ reason: 'quit' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, 'external-outer-session');

  // 4. External override while active is preserved on shutdown.
  delete process.env.PI_TMUX_SESSION;
  registerExt();
  await handlers.get('session_start')({ reason: 'startup' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, sessionA);
  process.env.PI_TMUX_SESSION = 'user-override';
  await handlers.get('session_shutdown')({ reason: 'quit' }, ctxA);
  assert.equal(process.env.PI_TMUX_SESSION, 'user-override');
  console.log('[PASS] process.env.PI_TMUX_SESSION ownership, restore, and override guards');
} finally {
  await handlers?.get('session_shutdown')?.({ reason: 'quit' }, makeCtx('repl-sess-a'));
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fixture.cleanup();
}
