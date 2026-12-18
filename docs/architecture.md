# pi-tmux-task architecture

This document describes the high-level architecture, runtime phases, and cleanup model for `pi-tmux-task`.

For detailed event detection rules, see [`tmux-task-event-flow.md`](tmux-task-event-flow.md).

## What the package adds

| Surface | Added by | Purpose |
|---|---|---|
| Skill `tmux-task-manager` | `skills/tmux-task-manager/SKILL.md` | Teaches the agent when/how to run long-running work as managed background tasks. |
| Slash command `/tmux-tasks` | `src/index.ts` | Shows and manages tasks for the current Pi session. |
| Bash env injection | `src/index.ts` `tool_call` handler | Prepends `export PI_TMUX_SESSION=...` to every Pi `bash` call. |
| Helper script `tmux-task-run.sh` | `skills/tmux-task-manager/tmux-task-run.sh` | Starts/reruns one named task slot inside injected `$PI_TMUX_SESSION`. |
| Task notifications | `src/index.ts` poller callback | Converts tmux state changes into UI notices or conversation messages. |

The extension does **not** register a new LLM tool. The agent still uses Pi's normal `bash` tool; this extension only injects the task-routing environment variable before the command runs.

## Core architecture

```text
Pi session
  ├─ extension runtime (src/index.ts)
  │   ├─ computes PI_TMUX_SESSION
  │   ├─ injects env into bash tool calls
  │   ├─ starts one active tmux poller
  │   ├─ registers /tmux-tasks
  │   └─ sends UI notices / task event messages
  │
  ├─ agent skill (skills/tmux-task-manager/SKILL.md)
  │   └─ tells the agent to use tmux-task-run.sh for long-running work
  │
  └─ tmux task session: pi-<project-slug>-<session-id>
      ├─ window: api-server      # one logical task slot
      ├─ window: tests-watch
      └─ window: review-reminder
```

Important boundaries:

- The extension observes only the configured tmux task session for the active Pi session.
- Historical same-project sessions are scanned only at startup for cleanup/notice, not continuously polled.
- Task identity is based on tmux `window_id`; task names are user-facing labels via `window_name`.
- The task helper runs commands from the directory where the helper is invoked, while task routing remains attached to `$PI_TMUX_SESSION`.

## Naming and routing

The tmux session name is:

```text
pi-<project-slug>-<session-id>
```

Where:

- `project-slug` comes from the basename of `ctx.cwd`, normalized by `src/context.ts`.
- `session-id` is the full Pi session id from `ctx.sessionManager.getSessionId()`.

`PI_TMUX_SESSION` is the only task-routing variable. The extension publishes it on `process.env` for the active Pi session (restoring prior state on `session_shutdown`) so child runtimes such as `codemode` REPLs inherit it, and also injects it explicitly into every Pi `bash` tool call:

```bash
export PI_TMUX_SESSION="<computed-session-name>"
```

Agents and helper scripts do not compute this value. If it is missing from a Pi bash call, managed task startup should fail fast instead of guessing an ad-hoc tmux session name.

Because `project-slug` uses only the basename, same-basename checkouts share the same historical-session scan prefix. This is intentional best-effort cleanup/notice behavior, not strict path ownership.

## Runtime phases

### Phase 1 — package load

**Trigger:** Pi loads this package.

**Key files:**

- `package.json`
- `src/index.ts`
- `skills/tmux-task-manager/SKILL.md`

**What happens:**

1. Pi loads `src/index.ts` as an extension.
2. Pi discovers `skills/tmux-task-manager/SKILL.md` as an on-demand skill.
3. The extension registers event handlers for:
   - `session_start`
   - `session_shutdown`
   - `tool_call`
   - `tool_result`
4. The extension registers the slash command `/tmux-tasks`.

No tmux task session is created just by loading the package.

### Phase 2 — Pi session starts

**Trigger:** Pi emits `session_start`.

**Key functions:**

- `sessionIdFor(ctx)`
- `sessionNameFor(ctx)`
- `ensureManagedSession(ctx)`
- `activateSession(pi, ctx)`
- `cleanAndNotifyStaleProjectSessions(ctx, currentSessionName)`

**What happens:**

1. The extension reads the Pi session id.
2. It computes `PI_TMUX_SESSION` from `ctx.cwd` and the session id.
3. It creates or reuses in-memory state for this Pi session:
   - previous tmux snapshot
   - deduped input prompts
   - bell-hook install state
4. It stops any previous active poller in this runtime.
5. It starts one poller for the current tmux task session, every 2 seconds.
6. In TUI mode, it updates the original footer task status with `ctx.ui.setStatus("tmux-task", ...)` when the session exists, with total/running/failed counts, omitting zeros and hiding an empty task list (e.g. `tmux:5-3-1`). Running includes input/notify and panes whose state is not yet known, matching the runtime active-task check; failed counts only confirmed nonzero exits. The format is total-running-failed, with zero fields and their preceding hyphens omitted. The prefix, total, and hyphens use the same dim color as the surrounding usage text; running counts use warning/yellow and failed counts use error/red, without bold. Placement is owned by the active footer: the native footer adds a status row, while the user’s inline-metrics-footer appends statuses to the usage row. Local preview commands using `--no-extensions` must explicitly include that footer extension to retain the inline layout. The inline metrics footer tracks the task text bounds in its usage row and emits `tmux-task:open-panel` through `pi.events` on a left click. The task extension listens for this event and opens the active session panel, with listener cleanup on shutdown/reload. The native Pi footer remains text-only. Footer clicks, `Alt+T`, and `/tmux-tasks` share one panel opener with duplicate-open protection. Task stats do not add an editor widget or replace the built-in footer. The panel retains detailed status labels and counts for all task states.
   In RPC mode, the same status key publishes a plain-text summary with mutually exclusive counts, such as `tmux: 5 tasks (1 input?, 1 failed, 2 running, 1 succeeded)`. Attention-first order is `input?`, `failed`, `unknown`, `running`, `succeeded`, `exited (code unknown)`. RPC derives exit/unknown states from the panel classification, but folds bells into running and requires the input-notification confirmation map (`notifiedInputs`) to match the current prompt before showing `input?`. That map is populated after matching prompt-like output across two polls and cleared when the prompt disappears, changes, or the pane stops being eligible. Input waits remain heuristic, hence the question mark. Bells remain events, not unread counts or a task state. Only nonzero counts appear; mixed states use parentheses and commas, while a single state omits the total (`tmux: 2 running`). Each window counts once, including completed windows until removed. An empty or missing task session clears the status. T3 Code 0.1.10 renders these updates in its Pi extension status area, including while idle. No RPC dialogs, task cards, or custom widgets are added; TUI formatting is unchanged.
7. It scans same-project historical tmux sessions:
   - no active tasks → kill the inactive tmux session;
   - active tasks → leave it running and notify the user via `ctx.ui.notify(...)`.
8. When possible, it enriches active historical-session notices with a Pi session title read back from tmux (`@pi_session_title`). Each Pi process writes its own title (display name, or the first user message as fallback) onto its tmux session while that session exists, so startup never scans Pi session files; sessions created before the title was written show no title.

Historical-session notices are **UI-only**. They are not sent with `pi.sendMessage(...)`, so they do not trigger an agent turn.

### Phase 3 — bash tool call execution and auto-backgrounding

**Trigger:** the agent calls the `bash` tool (overridden by `src/index.ts` via `pi.registerTool`).

**Key files:** `src/index.ts`, `src/tmux/auto-background.ts`, `src/tmux/commands.ts`.

**What happens:**

1. The overridden `bash` tool injects `PI_TMUX_SESSION` into the command environment via `createBashToolDefinition`'s `spawnHook` (keeping the command text unmodified).
2. When auto-backgrounding is enabled (threshold `backgroundAfter` > 0; extension configuration `autoBackgroundSeconds` / `PI_TMUX_AUTO_BG_SECONDS` resolved by `src/config.ts`, default `30s`, not a model-facing tool parameter), the command is not an explicit `tmux-task-run.sh` / single-command `tmux` control call, `tmux` is available, and `timeout` (if given) exceeds `backgroundAfter`:
   - The command runs in an isolated staging tmux session (`_pi-tmux-stage-<session-id>`) with a real PTY, `remain-on-exit on`, `pipe-pane` streaming through a FIFO for real-time `onUpdate` output, and a per-pane `pane-died` hook for instant exit detection.
   - If the command finishes before `backgroundAfter`, its staging window is killed immediately and the tool returns a normal Pi `bash` result (exact exit code, truncation, `structuredContent`). The task session `$PI_TMUX_SESSION` is never created.
   - If the command is still running at `backgroundAfter`, the window is configured with its unique derived (or requested `taskName`) name, `@pi_task_command`, `@pi_task_cwd`, and `remain-on-exit on` in staging, then promoted atomically into `$PI_TMUX_SESSION` via `tmux move-window` (using a single tmux command sequence when creating the session so pollers never see a placeholder window), followed by setting the session environment, bell hook, and Pi session title (`@pi_session_title`). The promoted task is registered optimistically in `previousSnapshot`, UI status updates immediately, and the tool returns a non-error handoff message with `session`, `window_id`, `task`, `cwd`, and recent output. Subsequent exit, bell, and interactive prompt (`input`) events flow through the standard poller and `[tmux-task notification]` pipeline, and the task remains interactive via `tmux send-keys`.
   - `timeout` and `backgroundAfter` are orthogonal: if `timeout` was provided and exceeds `backgroundAfter`, the remaining deadline carries over to the backgrounded task. When that deadline elapses, the extension terminates the pane process group (`SIGTERM`, escalating to `SIGKILL` / `kill-window` while preserving `remain-on-exit` output) and emits a timeout `[tmux-task notification]`.
3. When auto-backgrounding is disabled (threshold `0`), `timeout <= backgroundAfter` (so the hard deadline would fire before promotion anyway), bypassed, or `tmux` is unavailable, the call runs directly through Pi's `createLocalBashOperations()` with `PI_TMUX_SESSION` injected in `env`.

### Phase 4 — agent starts or reruns a task

**Trigger:** the skill tells the agent to run the helper.

**Key file:** `skills/tmux-task-manager/tmux-task-run.sh`

Typical command:

```bash
/path/to/skills/tmux-task-manager/tmux-task-run.sh <task-name> -- '<shell-command>'
```

**What the helper does:**

1. Requires `PI_TMUX_SESSION`.
2. Validates the task name.
3. Resolves the invocation cwd as the task cwd.
4. Creates the tmux session if it does not exist.
5. Creates or reuses a tmux window named after the task.
6. Enables `remain-on-exit` so output remains inspectable after exit.
7. Stores task metadata in tmux window options:
   - `@pi_task_command`
   - `@pi_task_cwd`
8. Installs/refreshes the bell hook for the session.
9. Exports the effective `PI_TMUX_SESSION` inside the task pane.
10. Clears stale Pi session variables inside the task pane.
11. Respawns the window with the requested shell command.

Helper output has a stable field format:

```text
session=<tmux-session>
window_id=@12
task=api-server
cwd=/path/to/project
```

### Phase 5 — launch tool result is processed

**Trigger:** Pi emits `tool_result` for a successful `bash`, `powershell`, or `codemode` call.

**Key functions:**

- `tasksFromStartedOutput(output, expectedSessionName)` (with `taskFromStartedOutput` for single-task compatibility)
- `registerStartedTask(ctx, startedTask)`

**What happens:**

1. The extension looks for helper output fields: `session`, `window_id`, `task`, `cwd`.
2. If the output belongs to the current `PI_TMUX_SESSION` and its window is absent from `previousSnapshot`, the task is registered optimistically. This preserves immediate footer visibility and completion detection for very short tasks.
3. For an existing window, the observed baseline is preserved and a serialized fresh tmux read discovers its current state. A changed primary pane id or process id identifies a genuine rerun, including one already dead by the next observation. Late helper output cannot reset the same observed exit to `starting`.

The helper output format is unchanged. Run identity is observer-side, using tmux's `pane_id` and `pane_pid`. See [event flow](tmux-task-event-flow.md) for its snapshot-observation limits.

If the bash command was unrelated to `tmux-task-run.sh`, this phase does nothing.

### Phase 6 — poller collects tmux snapshots

**Trigger:** poller interval or `/tmux-tasks` refresh.

**Key files:**

- `src/tmux/poller.ts`
- `src/tmux/snapshot.ts`
- `src/tmux/commands.ts`
- `src/tmux/parse.ts`

**What happens:**

The poller collects a `TmuxSnapshot` for the active session using tmux commands:

```bash
tmux has-session
tmux list-windows
tmux list-panes
tmux capture-pane
```

Each tmux window becomes one `TmuxTaskSnapshot` with fields such as:

- `windowId`
- `windowName`
- `paneId`
- `currentCommand`
- `taskCwd`
- `dead`
- `exitCode`
- `bell`
- `bellCount`
- `outputPreview`

Snapshot collection is best-effort for multi-pane windows: the first matching pane is treated as the primary task pane.

### Phase 7 — snapshot diff becomes semantic events

**Trigger:** a new snapshot arrives.

**Key file:** `src/tmux/events.ts`

**What happens:**

The extension diffs the previous and current snapshots into semantic task events:

| Event | Meaning |
|---|---|
| `started` | A new live tmux window appeared. |
| `exited` | A task became dead, or a newly observed task is already dead after baseline. |
| `notify` | A task emitted a terminal bell. |
| `input` | A live task appears to be waiting at a stable prompt. |
| `disappeared` | A previously live window disappeared without becoming a dead pane first. |

Important details:

- The first snapshot establishes baseline and does not replay historical running/dead/bell events.
- `input` requires a live known pane and the same prompt-like output across two polls.
- Repeated `input` notifications are deduped per `windowId + prompt`.
- If a task rings and exits in the same snapshot, the semantic order is `notify` then `exited`, and delivery text collapses them into one combined notification.
- Dead window cleanup does not produce `disappeared` notifications.

### Phase 8 — event delivery chooses UI vs conversation

**Trigger:** after event diff and input dedupe.

**Key functions:**

- `formatTmuxTaskEvents(events)`
- `formatTmuxTaskNotice(events)`
- `getTmuxTaskMessageOptions(events)`
- `handleActiveSnapshot(...)`

**Delivery rules:**

| Event set | Delivery | Agent turn? |
|---|---|---|
| only `started` | `ctx.ui.notify(...)` | No |
| `exited` / `notify` / `input` / `disappeared` | `pi.sendMessage(...)` with `[tmux-task notification]` | Yes, configured `followUp` (default) or `steer` |
| historical active sessions at startup | `ctx.ui.notify(...)` | No |
| `/tmux-tasks` UI actions | `ctx.ui.notify(...)` or panel UI | No |

Configuration (`src/config.ts`): `notificationDelivery` and `autoBackgroundSeconds` resolve per key as environment variable (`PI_TMUX_NOTIFICATION_DELIVERY`, `PI_TMUX_AUTO_BG_SECONDS`, read when used) > trusted project `.pi/tmux-task.json` > global `<getAgentDir()>/tmux-task.json` > defaults. `session_start` (including `/reload`) loads the files into `runtime.fileConfig`, warns about invalid layers, and re-registers the `bash` tool when the threshold named in its description changes. See the [README configuration section](../README.md#configuration).

Conversation task messages include details metadata marking them as extension-generated task state rather than user input.

### Phase 9 — user or agent manages tasks

**Slash command:**

```text
/tmux-tasks
/tmux-tasks prune-dead
/tmux-tasks kill-all
/tmux-tasks kill-all --yes
```

**Direct tmux inspection:**

```bash
tmux list-windows -t "$PI_TMUX_SESSION" -F '#{window_id}\t#{window_name}'
tmux list-panes -s -t "$PI_TMUX_SESSION" -F '#{window_id}\t#{window_name}\t#{pane_id}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}'
tmux capture-pane -pt @12 -S -80
```

**Cleanup semantics:**

- `prune-dead` kills only dead/exited task windows in the current Pi task session.
- `kill-all` kills the entire current Pi task session after confirmation.
- Pi shutdown kills the current Pi task session only when it has no active tasks.
- Pi shutdown preserves the current Pi task session when any task is still active.
- The next session startup may clean inactive historical sessions automatically.

### Phase 10 — session shutdown

**Trigger:** Pi emits `session_shutdown`.

**What happens:**

1. The extension stops the active poller.
2. It snapshots the current Pi task tmux session.
3. If the session exists and has no active tasks, the whole tmux session is killed.
4. If any task is active, the tmux session is preserved.
5. The current session runtime entry is removed.
6. If the reason is `quit`, process-local runtime maps are cleared.
7. The status line is cleared.

Inactive historical sessions are also cleaned on the next startup scan as a fallback.

## Lifecycle summary

```text
package load
  -> register extension hooks, command, skill

session_start
  -> compute session name
  -> start active poller
  -> cleanup inactive historical sessions
  -> notify user about active historical sessions

bash tool_call
  -> inject PI_TMUX_SESSION

agent runs tmux-task-run.sh
  -> create/reuse tmux session + task window
  -> run command in task cwd
  -> print session/window/task/cwd fields

tool_result
  -> parse helper output
  -> optimistically register started task

poll tick
  -> collect tmux snapshot
  -> diff events
  -> update status
  -> UI notice or conversation message

/tmux-tasks
  -> inspect, refresh, prune dead windows, or kill current task session

session_shutdown
  -> stop active poller
  -> cleanup current tmux session when it has no active tasks
  -> preserve current tmux session when it still has active tasks
  -> clear in-memory runtime state on quit
```

## Cleanup model

| Cleanup point | What is cleaned | What is preserved |
|---|---|---|
| Startup historical scan | Same-project historical sessions with zero active tasks | Historical sessions with active tasks |
| `/tmux-tasks prune-dead` | Dead windows in current Pi task session | Running windows |
| `/tmux-tasks kill-all` | Entire current Pi task session after confirmation | Other Pi/task sessions |
| `session_shutdown` | Poller, in-memory runtime entry, and the current tmux session when it has zero active tasks | Current tmux session when any task is still active |

This model avoids killing running work just because Pi or a Paseo-managed agent exits, while still removing abandoned sessions that contain no live tasks.

## Invariants and gotchas

- `PI_TMUX_SESSION` is the only routing variable.
- The helper must be used for managed tasks; ad-hoc tmux sessions are not part of the product contract.
- The active poller observes one tmux session only.
- Historical-session cleanup scans by `pi-<project-slug>-` prefix only.
- Historical active-session notices show the Pi session title only when that tmux session carries `@pi_session_title`. Startup must stay a few tmux calls: never list or parse Pi session files there (a project with thousands of sessions took over 10 seconds).
- `project-slug` is basename-based, so same-basename projects may share historical cleanup/notice scope.
- The first snapshot is a baseline, not a replay of old events.
- Multi-pane windows are best-effort; the first matching pane is treated as primary.
- Conversation messages are for actionable task events; UI notices are for user-only state and non-agent-triggering information.
