# Manual T3 status test

Use a repository checkout with dependencies installed and `tmux` available. This is an opt-in manual test, separate from `npm run check`.

## Open the test workspace

1. Add this checkout's `test/t3-demo` directory as a separate project in T3 Code. Its workspace root must be `test/t3-demo`, not the repository root.
2. Choose the Pi provider and start a new conversation in that project. Use the existing directory, not a new worktree: the test must load the current local source, including uncommitted changes.
3. If Pi reports that project resources were skipped because the folder is not trusted, grant trust to the test directory using Pi's normal `/trust` flow and start a new test conversation. Do not change global trust defaults.

The checked-in `test/t3-demo/.pi/settings.json` loads the extension and skill from the checkout through a relative package path. It also disables the corresponding extension and skill from a personal Git installation of `github.com/ttttmr/pi-tmux-task` in this test workspace, avoiding duplicate loading. If your personal installation uses another source, such as npm, adapt that override to its package source before testing.

Do not copy the test settings into the repository root or your user settings. Pi only reads this fixture when its working directory is `test/t3-demo`; normal project conversations keep their existing configuration. No per-machine path or local ignore rule is needed.

## Start the status demo

Give the test conversation this prompt:

```text
Run a manual tmux status demo using the locally loaded tmux-task-manager skill.
Launch exactly these five named tasks with its helper and the injected
PI_TMUX_SESSION. Do not compute or manually override the session name.

- demo-running: echo 'Demo running'; sleep 900
- demo-input: printf 'Proceed? [y/N] '; read -r -t 900 answer || true; echo 'Demo input finished'
- demo-notify: printf 'Demo terminal bell\a\n'; sleep 900
- demo-done: echo 'Demo success (intentional)'; exit 0
- demo-failed: echo 'Demo failure (intentional)'; exit 7

Keep the tasks as they are so I can inspect the Pi extension status area.
The failure, terminal bell, and input prompt are intentional. Do not answer
the input, retry the failed task, or clear completed windows. Do not poll
for completion or wait 15 minutes; end your turn after setup. Later demo
notifications are expected and do not require restarting or changing tasks.
```

After the next snapshots, the Pi extension status area should show:

```text
Pi · tmux: 5 tasks (1 input?, 1 failed, 2 running, 1 succeeded)
```

Check that the text remains visible while the conversation is idle. The bell task still counts as running; its bell is an event notification, not a separate status. The input task initially counts as running and changes to `input?` after its prompt is stable across two polls. Newly launched panes can briefly appear as `unknown` before their first confirmed snapshot. Mixed states use parentheses and commas; a single state should collapse to a count and label, such as `tmux: 2 running`. These are real tmux tasks, not mocked UI data.

## Finish testing

The active demo processes finish after at most 15 minutes, but completed windows remain so their status can still be inspected. When finished, ask the test conversation to remove only its five `demo-*` task windows. Do not remove other conversations' tasks.

Return to the normal project to continue work. No configuration needs to be copied back, disabled, or ignored. Keep the test configuration tracked so the same workspace can be used for future tests.
