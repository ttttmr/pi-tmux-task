import assert from 'node:assert/strict';
import {
  annotateManualKillEvents,
  annotateTimeoutEvents,
  firstUserMessageText,
  hasActiveTmuxTasks,
  shouldCleanUpTmuxSessionOnShutdown,
  taskFromStartedOutput,
  tasksFromStartedOutput,
} from '../src/index.ts';

const output = 'session=pi-project-hash-aaa\nwindow_id=@12\ntask=api-server\ncwd=/tmp/project\n';
const task = taskFromStartedOutput(output, 'pi-project-hash-aaa');
assert.equal(task.windowId, '@12');
assert.equal(task.windowName, 'api-server');
assert.equal(task.taskCwd, '/tmp/project');
assert.equal(task.paneId, undefined);
assert.equal(task.paneStateKnown, false);
assert.equal(taskFromStartedOutput(output, 'pi-project-hash-bbb'), undefined);
assert.equal(taskFromStartedOutput('window_id=@13\ntask=legacy\n', 'pi-project-hash-aaa'), undefined);
assert.equal(taskFromStartedOutput('window_id=@13\ntask=legacy\n')?.windowName, 'legacy');

const multiOutput = [
  'cwd=/tmp/unrelated',
  'session=pi-project-hash-aaa',
  'session_created=true',
  'window_id=@12',
  'task=api-server',
  'cwd=/tmp/project',
  'extra log line',
  'session=pi-project-hash-bbb',
  'window_id=@99',
  'task=foreign-task',
  'cwd=/tmp/other',
  'session=pi-project-hash-aaa',
  'session_created=false',
  'window_id=@14',
  'task=web-dev',
  'cwd=/tmp/project/web',
  'session=pi-project-hash-aaa',
  'window_id=@12',
  'task=api-server',
  'cwd=/tmp/project',
].join('\n');
const multiTasks = tasksFromStartedOutput(multiOutput, 'pi-project-hash-aaa');
assert.equal(multiTasks.length, 2);
assert.equal(multiTasks[0].windowId, '@12');
assert.equal(multiTasks[0].windowName, 'api-server');
assert.equal(multiTasks[0].taskCwd, '/tmp/project');
assert.equal(multiTasks[1].windowId, '@14');
assert.equal(multiTasks[1].windowName, 'web-dev');
assert.equal(multiTasks[1].taskCwd, '/tmp/project/web');

assert.equal(firstUserMessageText([]), undefined);
assert.equal(
  firstUserMessageText([
    { type: 'thinking_level_change' },
    { type: 'message', message: { role: 'assistant', content: 'ignored' } },
    { type: 'message', message: { role: 'user', content: '   ' } },
    { type: 'message', message: { role: 'user', content: [{ type: 'image' }, { type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] } },
    { type: 'message', message: { role: 'user', content: 'later' } },
  ]),
  'hello world',
);
assert.equal(firstUserMessageText([{ type: 'message', message: { role: 'user', content: 'plain string' } }]), 'plain string');

const disappearedEvent = {
  type: 'disappeared',
  previous: {
    windowId: '@12',
    windowName: 'api-server',
    paneStateKnown: true,
    dead: false,
    bell: false,
  },
};
const manuallyKilledWindowIds = new Set(['@12']);
const annotated = annotateManualKillEvents([disappearedEvent], manuallyKilledWindowIds);
assert.equal(annotated[0].reason, 'user-killed');
assert.equal(manuallyKilledWindowIds.size, 0);
assert.equal(annotateManualKillEvents([disappearedEvent], manuallyKilledWindowIds)[0].reason, undefined);

const mixedEvents = annotateManualKillEvents(
  [
    disappearedEvent,
    { ...disappearedEvent, previous: { ...disappearedEvent.previous, windowId: '@13' } },
  ],
  new Set(['@13']),
);
assert.equal(mixedEvents[0].reason, undefined);
assert.equal(mixedEvents[1].reason, 'user-killed');

const timedOutWindows = new Map([['@12', 45], ['@13', 90], ['@14', 60]]);
const timeoutAnnotated = annotateTimeoutEvents(
  [
    { type: 'exited', task: { windowId: '@12', windowName: 'api', paneStateKnown: true, dead: true, exitCode: 143, bell: false } },
    { type: 'disappeared', previous: { windowId: '@13', windowName: 'worker', paneStateKnown: true, dead: false, bell: false } },
    { type: 'disappeared', previous: { windowId: '@14', windowName: 'killed', paneStateKnown: true, dead: false, bell: false }, reason: 'user-killed' },
  ],
  timedOutWindows,
);
assert.equal(timeoutAnnotated[0].reason, 'timeout');
assert.equal(timeoutAnnotated[0].timeoutSeconds, 45);
assert.equal(timeoutAnnotated[1].reason, 'timeout');
assert.equal(timeoutAnnotated[1].timeoutSeconds, 90);
assert.equal(timeoutAnnotated[2].reason, 'user-killed');
assert.equal(timedOutWindows.size, 0);

function snapshot(tasks, exists = true) {
  return {
    sessionName: 'pi-project-hash-aaa',
    exists,
    tasks,
    capturedAt: Date.now(),
  };
}

function tmuxTask(overrides = {}) {
  return {
    windowId: '@1',
    windowName: 'task',
    paneStateKnown: true,
    dead: false,
    bell: false,
    ...overrides,
  };
}

assert.equal(hasActiveTmuxTasks(snapshot([])), false);
assert.equal(shouldCleanUpTmuxSessionOnShutdown(snapshot([])), true);
assert.equal(hasActiveTmuxTasks(snapshot([tmuxTask({ dead: true, exitCode: 0 })])), false);
assert.equal(shouldCleanUpTmuxSessionOnShutdown(snapshot([tmuxTask({ dead: true, exitCode: 0 })])), true);
assert.equal(hasActiveTmuxTasks(snapshot([tmuxTask({ dead: false })])), true);
assert.equal(shouldCleanUpTmuxSessionOnShutdown(snapshot([tmuxTask({ dead: false })])), false);
assert.equal(hasActiveTmuxTasks(snapshot([tmuxTask({ paneStateKnown: false, dead: false })])), true);
assert.equal(shouldCleanUpTmuxSessionOnShutdown(snapshot([tmuxTask({ paneStateKnown: false, dead: false })])), false);
assert.equal(shouldCleanUpTmuxSessionOnShutdown(snapshot([], false)), false);

console.log('index function tests passed');
