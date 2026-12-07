# pi-tmux-task

`pi-tmux-task` is a Pi extension package for managing background tasks in the current Pi conversation.

It is useful when Pi needs to run work that should continue in the background, such as:

- development servers;
- watch commands;
- long-running tests, builds, or scans;
- log tails;
- delayed follow-up checks;
- parallel background subtasks.

The package uses `tmux` underneath, but users do not need to manage tmux sessions directly. In normal use, just ask Pi to run something as a background task.

[中文说明](README_ZH.md)

## Features

- **Background task convention**: one Pi conversation maps to one tmux task session; one logical task maps to one tmux window.
- **Auto-backgrounding on timeout**: normal `bash` commands still running after 30s (configurable via `autoBackgroundSeconds` / `PI_TMUX_AUTO_BG_SECONDS`, see [Configuration](#configuration); `0` disables; not a model-facing tool parameter) automatically move into a managed tmux background task with live PTY preserved—so interactive prompts (`[y/N]`, `password:`, etc.) still trigger notifications and can be answered via `tmux send-keys`.
- **Task notifications**: task exit, terminal bell, input wait, or unexpected disappearance can notify the active Pi conversation.
- **Task inspection and management**: `/tmux-tasks` shows tasks, previews output, prunes exited task windows, and can kill tasks.
- **Conversation isolation**: different Pi conversations use different task sessions.
- **Automatic cleanup**: inactive task sessions are cleaned up when safe; active tasks are preserved.

## Included resources

- **Pi extension**: `src/index.ts`
  - overrides `bash` to inject `PI_TMUX_SESSION` and auto-background commands exceeding the foreground threshold (default 30s) into tmux;
  - polls tmux task state;
  - sends task event notifications;
  - registers `/tmux-tasks`.

- **Skill**: `skills/tmux-task-manager/SKILL.md`
  - teaches the agent when to use background tasks;
  - defines task naming, inspection, notification handling, and cleanup rules.

- **Skill helper script**: `skills/tmux-task-manager/tmux-task-run.sh`
  - bundled with the skill;
  - called by the agent via the skill-relative path;
  - not intended as a user-facing global command.

- **Slash command**: `/tmux-tasks`
  - user-facing command for viewing and managing background tasks in the current Pi conversation.

## Usage

After installation, ask Pi for background work in natural language:

```text
Start the dev server in the background.
```

```text
Run the long test suite and tell me when it finishes.
```

```text
Watch the worker logs and notify me if there is an error.
```

The original footer status area shows `tmux:5-3-1`. The fields are total-running-failed. Zero counts and their preceding hyphens are omitted; an empty task list hides the status. Running includes tasks waiting for input, tasks with notifications, and panes whose state is not yet confirmed. Failed counts only confirmed nonzero exits. The prefix, total, and hyphens use the same dim color as the surrounding usage text; running counts are yellow and failed counts are red. Press **Alt+T** in either terminal mode to open the task panel. With the inline metrics footer integration, clicking the tmux status in fullscreen mode opens the same task panel. The default Pi footer is text-only; use Alt+T there. Placement follows the active footer: Pi’s default footer uses a separate status row, while an inline footer can show it in the usage row. When testing with `--no-extensions`, explicitly load your inline footer extension with another `-e` to preserve that layout. The panel shows all individual task states and detailed status counts. The overview disappears when the task session no longer exists. Requires Pi 1.4.0 or newer.

### T3 Code status

When Pi runs in RPC mode, the extension publishes plain-text task counts instead of the compact terminal format. T3 Code 0.1.10 displays them in its Pi extension status area, for example:

```text
Pi · tmux: 5 tasks (1 input?, 1 failed, 2 running, 1 succeeded)
```

Counts update on each snapshot, including while the conversation is idle. Each tmux window counts as one task, including completed windows until they are removed; these are not historical execution totals. Only nonzero counts appear, in this order: `input?` (a suspected input wait confirmed by the same stable-prompt logic as input notifications), `failed` (a confirmed nonzero exit), `unknown` (pane state not yet confirmed), `running` (a live task without a confirmed input hint), `succeeded` (exit 0, not a verified business outcome), and `exited (code unknown)` (confirmed exit without an exit code). The counts are mutually exclusive and add up to the total. Mixed states use parentheses and commas; a single state omits the redundant total, for example `tmux: 2 running` or `tmux: 3 succeeded`. Terminal bells remain event notifications, not a separate task state or unread count. An empty task list or missing tmux session clears the status. This integration only adds status text, not a T3 task panel or native task cards. The terminal footer and task panel remain unchanged in Pi TUI mode.

### Task commands (Pi TUI)

You can also view current background tasks in Pi TUI mode with the command:

```text
/tmux-tasks
```

Prune exited task windows:

```text
/tmux-tasks prune-dead
```

Kill all background tasks for the current conversation:

```text
/tmux-tasks kill-all
```

## Configuration

The extension reads its own `tmux-task.json` (not Pi's `settings.json`) from two optional places:

- global: `~/.pi/agent/tmux-task.json` (Pi's agent directory; respects `PI_CODING_AGENT_DIR`);
- project: `.pi/tmux-task.json` in the directory where Pi starts. Like Pi's other project configuration, it is read only for trusted projects; an untrusted project's file is ignored with a warning.

```json
{
  "notificationDelivery": "steer",
  "autoBackgroundSeconds": 60
}
```

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `notificationDelivery` | `PI_TMUX_NOTIFICATION_DELIVERY` | `followUp` | When task notifications reach a busy agent (see below). Both values wake an idle agent. |
| `autoBackgroundSeconds` | `PI_TMUX_AUTO_BG_SECONDS` | `30` | Seconds before a still-running `bash` call moves into a background task; `0` disables. |

Precedence per key: environment variable > project file > global file > default. A missing key or `{}` inherits the next layer. Invalid JSON, unknown keys, and invalid values produce a warning with the file path (or variable name) and are ignored; other valid values still apply. Files are read at session start and on `/reload`; environment variables are read when used.

Notification timing while Pi is working:

- `followUp`: delivered when the current agent chain would stop (no more tool calls).
- `steer`: delivered after the current assistant turn's tool batch, before the next model call. It does not interrupt token streaming or a running command, but the agent sees the notification while it is still mid-task.

`nextTurn` is not offered, because it would not wake the agent. Changing the timing does not retract notifications that are already queued.

## Installation

```bash
pi install npm:pi-tmux-task
```

Pin a version:

```bash
pi install npm:pi-tmux-task@0.2.0
```

Install locally for a project:

```bash
pi install -l npm:pi-tmux-task
```

Try it for one Pi run:

```bash
pi -e npm:pi-tmux-task
```

`tmux` must be available on the system `PATH`.

## Documentation

- [Architecture and lifecycle](docs/architecture.md)
- [Task event flow](docs/tmux-task-event-flow.md)

## Development

```bash
npm install
npm run check
```

Pi loads the TypeScript extension source directly; there is no separate build step.

For an opt-in T3 status test without changing your normal project or user configuration, open the dedicated `test/t3-demo` workspace. See [Manual T3 status test](docs/t3-testing.md).

## License

MIT. See [LICENSE](LICENSE).
