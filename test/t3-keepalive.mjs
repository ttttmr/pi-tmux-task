import assert from 'node:assert/strict';
import {
  T3_KEEPALIVE_IDLE_MS,
  formatT3KeepaliveMessage,
  isRunningUnderT3,
  listKeepaliveTasks,
  resumeAgentTurnState,
  shouldSendT3Keepalive,
} from '../src/t3-keepalive.ts';

function task(overrides = {}) {
  return {
    windowId: '@1',
    windowName: 'build',
    paneId: '%1',
    paneStateKnown: true,
    currentCommand: 'node',
    taskCwd: undefined,
    dead: false,
    exitCode: undefined,
    bell: false,
    bellCount: undefined,
    outputPreview: undefined,
    ...overrides,
  };
}

// T3 detection requires both RPC mode and the T3 thread env var.
assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: 'abc' }, 'rpc'), true);
assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: 'abc' }, 'tui'), false);
assert.equal(isRunningUnderT3({}, 'rpc'), false);
assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: '' }, 'rpc'), false);

// Only tasks not confirmed dead keep the session alive; unknown pane state counts.
const snapshot = {
  sessionName: 's',
  exists: true,
  capturedAt: 0,
  tasks: [task(), task({ windowId: '@2', windowName: 'done', dead: true, exitCode: 0 }), task({ windowId: '@3', windowName: 'probe', paneStateKnown: false })],
};
assert.deepEqual(listKeepaliveTasks(snapshot).map((t) => t.windowId), ['@1', '@3']);
assert.deepEqual(listKeepaliveTasks({ ...snapshot, exists: false }), []);
assert.deepEqual(listKeepaliveTasks(undefined), []);

const idle = { running: false, lastSettledAt: 0, lastKeepaliveAt: undefined };
const base = { enabled: true, turn: idle, agentIdle: true, now: T3_KEEPALIVE_IDLE_MS, runningTaskCount: 1 };
assert.equal(T3_KEEPALIVE_IDLE_MS, 20 * 60 * 1000);
assert.equal(shouldSendT3Keepalive(base), true);
assert.equal(shouldSendT3Keepalive({ ...base, now: T3_KEEPALIVE_IDLE_MS - 1 }), false);
assert.equal(shouldSendT3Keepalive({ ...base, enabled: false }), false);
assert.equal(shouldSendT3Keepalive({ ...base, turn: { ...idle, running: true } }), false);
assert.equal(shouldSendT3Keepalive({ ...base, runningTaskCount: 0 }), false);
// Pi may be busy (prompt prep, compaction) before agent_start fires.
assert.equal(shouldSendT3Keepalive({ ...base, agentIdle: false }), false);
assert.equal(shouldSendT3Keepalive({ ...base, idleMs: 1000, now: 1000 }), true);
// A keepalive that never became a turn waits another full interval before resending.
assert.equal(shouldSendT3Keepalive({ ...base, turn: { ...idle, lastKeepaliveAt: 10 }, now: T3_KEEPALIVE_IDLE_MS + 9 }), false);
assert.equal(shouldSendT3Keepalive({ ...base, turn: { ...idle, lastKeepaliveAt: 10 }, now: T3_KEEPALIVE_IDLE_MS + 10 }), true);

// A turn longer than the interval never gets a keepalive; the clock starts when it settles.
const longTurnStart = 0;
const longTurnEnd = 25 * 60 * 1000;
assert.equal(shouldSendT3Keepalive({ ...base, turn: { running: true, lastSettledAt: longTurnStart, lastKeepaliveAt: undefined }, now: longTurnEnd }), false);
const afterLongTurn = { running: false, lastSettledAt: longTurnEnd, lastKeepaliveAt: undefined };
assert.equal(shouldSendT3Keepalive({ ...base, turn: afterLongTurn, now: longTurnEnd + T3_KEEPALIVE_IDLE_MS - 1 }), false);
assert.equal(shouldSendT3Keepalive({ ...base, turn: afterLongTurn, now: longTurnEnd + T3_KEEPALIVE_IDLE_MS }), true);
// An earlier keepalive that started that long turn does not shorten the next wait.
assert.equal(shouldSendT3Keepalive({ ...base, turn: { ...afterLongTurn, lastKeepaliveAt: longTurnStart }, now: longTurnEnd + T3_KEEPALIVE_IDLE_MS - 1 }), false);

// A fresh process starts counting now; a same-process reload keeps the saved deadline.
assert.deepEqual(resumeAgentTurnState(undefined, true, 500), { running: false, lastSettledAt: 500, lastKeepaliveAt: undefined });
const saved = { running: false, lastSettledAt: 100, lastKeepaliveAt: 50 };
assert.equal(resumeAgentTurnState(saved, true, 500), saved);
// A running flag left over from the old handlers is cleared once Pi is idle.
assert.deepEqual(resumeAgentTurnState({ ...saved, running: true }, true, 500), { running: false, lastSettledAt: 500, lastKeepaliveAt: 50 });
assert.equal(resumeAgentTurnState({ ...saved, running: true }, false, 500).running, true);

assert.equal(
  formatT3KeepaliveMessage([task({ currentCommand: 'curl -H "Authorization: Bearer s3cret"' }), task({ windowId: '@3', windowName: 'probe', paneStateKnown: false })]),
  '[tmux-task keepalive] 2 task(s) still running:\n- @1 (build): running\n- @3 (probe): unknown',
);

console.log('t3-keepalive tests passed');
