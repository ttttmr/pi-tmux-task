// Drives the real extension entry with a fake Pi API, a fake tmux, and a fake monotonic clock.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// Track poller intervals so a leaked poller is visible and the live one can be ticked on demand.
const liveIntervals = new Map();
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ...rest) => {
  const id = realSetInterval(fn, ...rest);
  liveIntervals.set(id, fn);
  return id;
};
globalThis.clearInterval = (id) => {
  liveIntervals.delete(id);
  realClearInterval(id);
};

let now = 0;
Object.defineProperty(globalThis, 'performance', { value: { now: () => now }, configurable: true });
process.env.T3CODE_THREAD_ID = 'lifecycle-thread';

// Each poll syncs the Pi session title into tmux; holding that call parks a poll mid-flight.
let titleWaiters = [];
const nextTitleSync = () => new Promise((resolve) => titleWaiters.push(resolve));
let holdCleanup = false;
let releaseCleanup;
let holdBellHook = false;
let releaseBellHook;
const tmuxCalls = [];
// The session named here reports a dead task window @2, so a prune against it would kill @2.
let deadWindowSession;
cp.execFile = (name, args, _opts, callback) => {
  tmuxCalls.push(args.join(' '));
  const target = args[args.indexOf('-t') + 1];
  const respond = (stdout = '') => queueMicrotask(() => callback(null, { stdout, stderr: '' }));
  if (name !== 'tmux') throw new Error(`unexpected command ${name}`);
  const cmd = args[0];
  if (cmd === 'set-option' && args[3] === '@pi_session_title') {
    const waiter = titleWaiters.shift();
    if (waiter) waiter(() => respond());
    else respond();
  } else if (cmd === 'has-session' && holdCleanup) releaseCleanup = () => respond();
  else if (cmd === 'set-hook' && holdBellHook) {
    holdBellHook = false;
    releaseBellHook = () => respond();
  }
  else if (cmd === 'kill-session') queueMicrotask(() => callback(Object.assign(new Error('kill failed'), { code: 1 })));
  else if (cmd === 'list-windows' && target === deadWindowSession) respond('old§@2§1§1§0§§old§\n');
  else if (cmd === 'list-panes' && target === deadWindowSession) respond('@2§old§%2§1§0§§old\n');
  else if (cmd === 'list-windows') respond('build§@1§1§1§0§§node§\n');
  else if (cmd === 'list-panes') respond('@1§build§%1§0§§node§build\n');
  else respond();
};
syncBuiltinESMExports();

const extension = (await import('../src/index.ts')).default;
const handlers = new Map();
const commands = new Map();
const messages = [];
const pi = {
  on: (name, fn) => handlers.set(name, fn),
  registerShortcut() {},
  registerCommand: (name, def) => commands.set(name, def.handler),
  events: { on: () => () => {} },
  sendMessage: (msg) => messages.push(msg.customType),
};
const ctx = {
  cwd: '/tmp/lifecycle',
  mode: 'rpc',
  isIdle: () => true,
  sessionManager: { getSessionId: () => 's', getSessionName: () => 'name' },
  hasUI: false,
  ui: { notify() {}, setStatus() {}, setWidget() {} },
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 10; i += 1) await tick(); };
// Fire the live poller's own interval callback, without reactivating the session.
const pollLive = async () => {
  assert.equal(liveIntervals.size, 1, 'exactly one live poller');
  [...liveIntervals.values()][0]();
  await settle();
};

extension(pi);
const firstPoll = nextTitleSync();
await handlers.get('session_start')({ reason: 'startup' }, ctx);
const releaseFirstPoll = await firstPoll;

// Reload starts while that poll is parked past the deadline; the stale poll must not wake the agent.
now = 20 * 60 * 1000;
holdCleanup = true;
const shuttingDown = handlers.get('session_shutdown')({ reason: 'reload' }, ctx);
releaseFirstPoll();
await tick();
assert.deepEqual(messages, [], 'a poll from a stopped poller must not send a keepalive');
releaseCleanup();
await shuttingDown;
holdCleanup = false;

// After the reload the new poller keeps the original deadline, so it is already due.
const secondPoll = nextTitleSync();
await handlers.get('session_start')({ reason: 'reload' }, ctx);
(await secondPoll)();
await tick();
assert.deepEqual(messages, ['tmux-task-keepalive'], 'reload keeps the keepalive deadline');

// A failed kill-all during a turn drops the session record; the turn end must still be tracked.
messages.length = 0;
await handlers.get('agent_start')({ type: 'agent_start' }, ctx);
await commands.get('tmux-tasks')('kill-all --yes', ctx);
// Settle later than the last keepalive, so only the settle time can explain the next deadline.
now += 5 * 60 * 1000;
await handlers.get('agent_settled')({ type: 'agent_settled', aborted: false }, ctx);
const settledAt = now;
now = settledAt + 20 * 60 * 1000 - 1;
await pollLive();
assert.deepEqual(messages.filter((m) => m === 'tmux-task-keepalive'), [], 'no keepalive before 20 idle minutes');
now = settledAt + 20 * 60 * 1000;
await pollLive();
assert.deepEqual(messages.filter((m) => m === 'tmux-task-keepalive'), ['tmux-task-keepalive'], 'turn state survives kill-all');

await handlers.get('session_shutdown')({ reason: 'quit' }, ctx);
assert.equal(liveIntervals.size, 0, 'quit stops every poller');

// A command whose activation is parked on the bell hook gets superseded by another Pi session
// whose task session holds a dead window: the stale command must not prune that window.
const ctxB = { ...ctx, sessionManager: { getSessionId: () => 'b', getSessionName: () => 'other' } };
deadWindowSession = 'pi-lifecycle-b';
messages.length = 0;
holdBellHook = true;
const staleCommand = commands.get('tmux-tasks')('prune-dead', ctx);
await tick();
await handlers.get('session_start')({ reason: 'startup' }, ctxB);
await settle();
tmuxCalls.length = 0;
releaseBellHook();
await staleCommand;
await settle();
assert.ok(!tmuxCalls.some((call) => call.startsWith('kill-window')), 'a superseded command kills no windows of another session');
assert.deepEqual(messages, [], 'a superseded command reports nothing');
assert.equal(liveIntervals.size, 1, 'only the newest activation owns a poller');
await handlers.get('session_shutdown')({ reason: 'quit' }, ctxB);
assert.equal(liveIntervals.size, 0, 'quit stops the newest poller with no leak');

console.log('t3-keepalive lifecycle tests passed');
