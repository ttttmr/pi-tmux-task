import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_TMUX_TASK_CONFIG,
  formatTmuxTaskConfigWarnings,
  loadTmuxTaskFileConfig,
  parseTmuxTaskConfigLayer,
  resolveTmuxTaskConfig,
} from '../src/config.ts';
import { getTmuxTaskMessageOptions } from '../src/tmux/events.ts';

assert.deepEqual(DEFAULT_TMUX_TASK_CONFIG, { notificationDelivery: 'followUp', autoBackgroundSeconds: 30 });

// Layer parsing: valid fields survive next to invalid or unknown ones.
assert.deepEqual(parseTmuxTaskConfigLayer({}), { layer: {}, problems: [] });
assert.deepEqual(parseTmuxTaskConfigLayer({ notificationDelivery: 'steer', autoBackgroundSeconds: 0 }), {
  layer: { notificationDelivery: 'steer', autoBackgroundSeconds: 0 }, problems: [],
});
assert.deepEqual(parseTmuxTaskConfigLayer({ notificationDelivery: 'steer', typo: 1 }).layer, { notificationDelivery: 'steer' });
assert.match(parseTmuxTaskConfigLayer({ typo: 1 }).problems[0], /unknown key "typo"/);
for (const value of [null, [], true, 'steer', 3]) {
  assert.deepEqual(parseTmuxTaskConfigLayer(value), { layer: {}, problems: ['expected a JSON object'] });
}
for (const delivery of [null, 'nextTurn', 'STEER', false, '']) {
  const result = parseTmuxTaskConfigLayer({ notificationDelivery: delivery, autoBackgroundSeconds: 12 });
  assert.deepEqual(result.layer, { autoBackgroundSeconds: 12 });
  assert.match(result.problems[0], /notificationDelivery must be/);
}
for (const seconds of [-1, '10', null, Number.NaN, 1e12]) {
  const result = parseTmuxTaskConfigLayer({ notificationDelivery: 'steer', autoBackgroundSeconds: seconds });
  assert.deepEqual(result.layer, { notificationDelivery: 'steer' });
  assert.match(result.problems[0], /autoBackgroundSeconds must be/);
}

// Environment > file layer > default; invalid env values warn and fall through.
assert.deepEqual(resolveTmuxTaskConfig({}, {}), { config: DEFAULT_TMUX_TASK_CONFIG, warnings: [] });
assert.deepEqual(resolveTmuxTaskConfig({ notificationDelivery: 'steer', autoBackgroundSeconds: 12 }, {}).config, {
  notificationDelivery: 'steer', autoBackgroundSeconds: 12,
});
assert.deepEqual(
  resolveTmuxTaskConfig({ notificationDelivery: 'steer', autoBackgroundSeconds: 12 }, {
    PI_TMUX_NOTIFICATION_DELIVERY: 'followUp', PI_TMUX_AUTO_BG_SECONDS: '0',
  }),
  { config: { notificationDelivery: 'followUp', autoBackgroundSeconds: 0 }, warnings: [] },
);
{
  const result = resolveTmuxTaskConfig({ notificationDelivery: 'steer', autoBackgroundSeconds: 12 }, {
    PI_TMUX_NOTIFICATION_DELIVERY: 'later', PI_TMUX_AUTO_BG_SECONDS: 'abc',
  });
  assert.deepEqual(result.config, { notificationDelivery: 'steer', autoBackgroundSeconds: 12 });
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /PI_TMUX_NOTIFICATION_DELIVERY="later"/);
  assert.match(result.warnings[1], /PI_TMUX_AUTO_BG_SECONDS="abc"/);
}
assert.deepEqual(resolveTmuxTaskConfig({}, { PI_TMUX_NOTIFICATION_DELIVERY: '  ', PI_TMUX_AUTO_BG_SECONDS: '' }).warnings, []);

// File layers: project over global, empty layers inherit, invalid layers keep other valid values.
const root = await mkdtemp(join(tmpdir(), 'pi-tmux-task-config-'));
try {
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  await mkdir(agentDir);
  await mkdir(join(cwd, '.pi'), { recursive: true });
  const globalFile = join(agentDir, 'tmux-task.json');
  const projectFile = join(cwd, '.pi', 'tmux-task.json');
  const load = (projectTrusted = true) => loadTmuxTaskFileConfig({ cwd, agentDir, projectTrusted });

  assert.deepEqual(await load(), { layer: {}, warnings: [] });
  await writeFile(globalFile, JSON.stringify({ notificationDelivery: 'steer', autoBackgroundSeconds: 45 }));
  assert.deepEqual(await load(), { layer: { notificationDelivery: 'steer', autoBackgroundSeconds: 45 }, warnings: [] });
  await writeFile(projectFile, '{}');
  assert.deepEqual((await load()).layer, { notificationDelivery: 'steer', autoBackgroundSeconds: 45 });
  await writeFile(projectFile, JSON.stringify({ autoBackgroundSeconds: 12 }));
  assert.deepEqual((await load()).layer, { notificationDelivery: 'steer', autoBackgroundSeconds: 12 });
  await writeFile(projectFile, JSON.stringify({ notificationDelivery: 'followUp' }));
  assert.deepEqual((await load()).layer, { notificationDelivery: 'followUp', autoBackgroundSeconds: 45 });

  // Untrusted projects: project file ignored with a warning only when it has content.
  let result = await load(false);
  assert.deepEqual(result.layer, { notificationDelivery: 'steer', autoBackgroundSeconds: 45 });
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes(projectFile) && /not trusted/.test(result.warnings[0]));
  await writeFile(projectFile, '{}');
  assert.deepEqual((await load(false)).warnings, []);

  for (const content of ['{', 'null', '{"notificationDelivery":"bad"}', '{"typo":true}']) {
    await writeFile(projectFile, content);
    result = await load();
    assert.deepEqual(result.layer, { notificationDelivery: 'steer', autoBackgroundSeconds: 45 }, content);
    assert.equal(result.warnings.length, 1);
    assert.ok(result.warnings[0].startsWith(`${projectFile}: `));
  }
  await rm(projectFile);
  await mkdir(projectFile);
  assert.match((await load()).warnings[0], /cannot read file/);
  await rm(projectFile, { recursive: true });

  await writeFile(globalFile, '{');
  await writeFile(projectFile, JSON.stringify({ notificationDelivery: 'steer' }));
  result = await load();
  assert.deepEqual(result.layer, { notificationDelivery: 'steer' });
  assert.match(result.warnings[0], /invalid JSON/);
  assert.ok(result.warnings[0].startsWith(globalFile));

  // Default agent dir follows PI_CODING_AGENT_DIR at call time.
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await writeFile(globalFile, JSON.stringify({ autoBackgroundSeconds: 90 }));
    await rm(projectFile);
    assert.deepEqual((await loadTmuxTaskFileConfig({ cwd })).layer, { autoBackgroundSeconds: 90 });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

assert.equal(formatTmuxTaskConfigWarnings([]), undefined);
assert.match(formatTmuxTaskConfigWarnings(['a: b']), /tmux-task configuration problems.*\n- a: b$/);

const exit = { type: 'exited', task: { windowId: '@1', windowName: 't', paneStateKnown: true, dead: true, exitCode: 1, bell: false } };
const started = { type: 'started', task: { ...exit.task, dead: false } };
assert.deepEqual(getTmuxTaskMessageOptions([exit]), { triggerTurn: true, deliverAs: 'followUp' });
assert.deepEqual(getTmuxTaskMessageOptions([exit], 'steer'), { triggerTurn: true, deliverAs: 'steer' });
assert.deepEqual(getTmuxTaskMessageOptions([started], 'steer'), { triggerTurn: false, deliverAs: 'steer' });

console.log('config tests passed');
