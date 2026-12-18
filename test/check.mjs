// Keep every check away from the user's default tmux server and configuration.
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isolatedTmux, repo } from './helpers/isolated-tmux.mjs';

const fixture = await isolatedTmux();
// An empty agent dir and no config env: the user's tmux-task.json must not change test behavior.
const env = { ...fixture.env, PI_CODING_AGENT_DIR: join(fixture.root, 'agent') };
delete env.PI_TMUX_NOTIFICATION_DELIVERY;
delete env.PI_TMUX_AUTO_BG_SECONDS;
await mkdir(env.PI_CODING_AGENT_DIR);
const options = { cwd: repo, env, stdio: 'inherit' };
try {
  execFileSync('bash', ['test/tmux-integration.sh'], options);
  for (const name of ['context', 'config', 'events', 'stale', 'session-title', 'index-functions', 'tasks-panel-static', 'tasks-overview', 't3-keepalive', 't3-keepalive-lifecycle', 'auto-background', 'poller', 'late-start', 'config-lifecycle', 'process-env-and-codemode']) {
    execFileSync(process.execPath, ['--experimental-strip-types', `test/${name}.mjs`], options);
  }
  execFileSync(process.execPath, ['--experimental-strip-types', '-e', "import('./src/index.ts')"], options);
} finally {
  await fixture.cleanup();
}
