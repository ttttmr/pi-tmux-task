// Real extension + helper + tmux + poller; Pi registration, UI and message sinks are mocked.
// Covers config loading on session_start/reload, bash tool re-registration, and env precedence.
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
await mkdir(join(cwd, '.pi'), { recursive: true });
await mkdir(agentDir);
const globalFile = join(agentDir, 'tmux-task.json');
const projectFile = join(cwd, '.pi', 'tmux-task.json');
const ENV_KEYS = ['PATH', 'TMUX', 'TMUX_PANE', 'PI_CODING_AGENT_DIR', 'PI_TMUX_NOTIFICATION_DELIVERY', 'PI_TMUX_AUTO_BG_SECONDS'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.PATH = fixture.env.PATH;
process.env.PI_CODING_AGENT_DIR = agentDir;
for (const key of ['TMUX', 'TMUX_PANE', 'PI_TMUX_NOTIFICATION_DELIVERY', 'PI_TMUX_AUTO_BG_SECONDS']) delete process.env[key];

let handlers;
const tools = [];
const sent = [];
const notices = [];
const api = {
  events: { on: () => () => {} },
  on: (name, handler) => handlers.set(name, handler),
  registerShortcut() {}, registerCommand() {},
  registerTool: (tool) => tools.push(tool),
  sendMessage: (message, options) => sent.push({ message, options }),
};
let trusted = true;
const sessionId = 'config-lifecycle';
const ctx = {
  cwd, mode: 'rpc', hasUI: false, isIdle: () => true, isProjectTrusted: () => trusted,
  sessionManager: { getSessionId: () => sessionId, getSessionName: () => undefined, getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined },
  ui: { setWidget() {}, setStatus() {}, notify: (text, level) => notices.push({ text, level }) },
};
const runtime = globalThis.__pi_tmux_task_runtime__;
const bash = () => tools.at(-1);
const threshold = () => /longer than ([\d.]+)s/.exec(bash().promptSnippet)?.[1];
const helper = join(repo, 'skills/tmux-task-manager/tmux-task-run.sh');
const launchEnv = { ...fixture.env, PI_TMUX_SESSION: computeTmuxSessionName(cwd, sessionId) };
const launch = (name, command) => exec('bash', ['-c', `${quote(helper)} ${name} -- ${quote(command)}`], { env: launchEnv, cwd });
async function waitForMessage(count) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    await runtime.activePoller.refreshNow();
    if (sent.length >= count) return sent[count - 1];
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`expected ${count} task messages, got ${sent.length}`);
}
async function start() {
  handlers = new Map();
  notices.length = 0;
  extension(api);
  await handlers.get('session_start')({}, ctx);
}
const warnings = () => notices.filter((n) => n.level === 'warning').map((n) => n.text).join('\n');

try {
  await writeFile(globalFile, JSON.stringify({ notificationDelivery: 'steer', autoBackgroundSeconds: 45 }));
  await writeFile(projectFile, JSON.stringify({ autoBackgroundSeconds: 0.5 }));

  handlers = new Map();
  extension(api);
  assert.equal(tools.length, 1);
  assert.equal(threshold(), '30', 'load-time registration uses the default before files are read');
  await handlers.get('session_start')({}, ctx);
  assert.equal(tools.length, 2, 'session_start re-registers bash once the configured threshold is known');
  assert.equal(threshold(), '0.5');
  assert.match(bash().description, /after 0\.5s/);
  assert.equal(warnings(), '');
  await runtime.activePoller.refreshNow(); // empty baseline

  // The project threshold drives real auto-backgrounding; the global delivery drives the exit message.
  const promoted = await bash().execute('cfg-1', { command: 'echo start; sleep 1.5', taskName: 'cfg-slow' }, undefined, undefined, ctx);
  assert.equal(promoted.details.backgrounded, true);
  let message = await waitForMessage(1);
  assert.match(message.message.content, /cfg-slow.*exited with code 0/);
  assert.deepEqual(message.options, { triggerTurn: true, deliverAs: 'steer' });
  console.log('[PASS] project threshold + global steer: bash re-registered, auto-backgrounded, steer exit');

  // Environment overrides files, read per use without a reload.
  process.env.PI_TMUX_NOTIFICATION_DELIVERY = 'followUp';
  await launch('cfg-env', 'exit 3');
  message = await waitForMessage(2);
  assert.match(message.message.content, /cfg-env.*exited with code 3/);
  assert.equal(message.options.deliverAs, 'followUp');
  delete process.env.PI_TMUX_NOTIFICATION_DELIVERY;
  console.log('[PASS] PI_TMUX_NOTIFICATION_DELIVERY overrides configuration files');

  // Reload in an untrusted project: project file ignored with a warning; global threshold applies.
  await handlers.get('session_shutdown')({ reason: 'reload' }, ctx);
  trusted = false;
  await start();
  assert.equal(threshold(), '45');
  assert.match(warnings(), /tmux-task\.json: ignored because this project is not trusted/);
  trusted = true;

  // Env threshold beats both files; 0 disables auto-backgrounding in the tool text.
  await handlers.get('session_shutdown')({ reason: 'reload' }, ctx);
  process.env.PI_TMUX_AUTO_BG_SECONDS = '0';
  await start();
  assert.equal(threshold(), undefined);
  assert.doesNotMatch(bash().description, /background task/);
  process.env.PI_TMUX_AUTO_BG_SECONDS = 'nope';
  await handlers.get('session_shutdown')({ reason: 'reload' }, ctx);
  await start();
  assert.equal(threshold(), '0.5', 'invalid env value falls through to the files');
  assert.match(warnings(), /PI_TMUX_AUTO_BG_SECONDS="nope"/);
  delete process.env.PI_TMUX_AUTO_BG_SECONDS;

  // Edited files apply on reload; invalid values warn with the file path and fall back.
  await handlers.get('session_shutdown')({ reason: 'reload' }, ctx);
  await writeFile(globalFile, '{"notificationDelivery":"later"}');
  await writeFile(projectFile, '{');
  await start();
  assert.equal(threshold(), '30');
  assert.ok(warnings().includes(`${globalFile}: notificationDelivery must be`));
  assert.ok(warnings().includes(`${projectFile}: invalid JSON`));
  await runtime.activePoller.refreshNow();
  await launch('cfg-default', 'exit 0');
  message = await waitForMessage(3);
  assert.equal(message.options.deliverAs, 'followUp');
  console.log('[PASS] reload: trust gate, env threshold precedence, invalid files warn and fall back to defaults');
} finally {
  await handlers.get('session_shutdown')({ reason: 'quit' }, ctx);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  await fixture.cleanup();
}
