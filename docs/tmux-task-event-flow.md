# tmux task event flow

This document focuses on how tmux snapshots become semantic task events and how those events are delivered.

For the full extension lifecycle, helper flow, and cleanup model, see [`architecture.md`](architecture.md).

Related source files:

- `src/tmux/snapshot.ts`
- `src/tmux/events.ts`
- `src/tmux/poller.ts`
- `src/index.ts`

## Snapshot collection

The active poller observes only the configured Pi task tmux session.

`collectTmuxSnapshot(sessionName)` performs:

1. `tmux has-session -t <session>`
2. `tmux list-windows -t <session>`
3. `tmux list-panes -s -t <session>`
4. best-effort `remain-on-exit on` for observed windows
5. `tmux capture-pane` for recent output preview

If the session does not exist, the snapshot is:

```ts
{
  sessionName,
  exists: false,
  tasks: [],
  capturedAt,
}
```

If the session exists, each tmux window becomes one task snapshot.

Important task fields:

| Field | Meaning |
|---|---|
| `windowId` | Stable tmux id for the task window while it exists. |
| `windowName` | User-facing task name. |
| `paneId` | Primary pane id when known. |
| `panePid` | Process id reported by tmux for the primary pane; changes on respawn even when the pane id is reused. |
| `paneStateKnown` | Whether pane state was available from `list-panes`. |
| `currentCommand` | Metadata command, pane title, or pane command. |
| `taskCwd` | Helper-recorded task cwd when available. |
| `dead` | Whether the primary pane is dead. |
| `exitCode` | Dead pane exit status when tmux reports it. |
| `bell` | tmux window bell flag. |
| `bellCount` | Hook-maintained terminal bell counter. |
| `outputPreview` | Recent captured output. |

Multi-pane windows are best-effort: the first matching pane is treated as the primary task pane.

## Baseline rule

The first snapshot for a session establishes baseline state.

Existing running, dead, or bell-state tasks in the first snapshot do not produce historical events. Later changes from that baseline can produce events.

Fast-start exception: when `tmux-task-run.sh` prints helper output, `src/index.ts` can register the task optimistically during `tool_result`. This lets a short-lived task produce an `exited` event on the next poll even if it finished before the first normal poll tick.

This launch hint only seeds a window absent from the previous snapshot. An existing window keeps its observed state: the bash result can arrive after the poller has already recorded its exit. For an existing window, `tool_result` requests a serialized refresh begun after the result arrives, waiting for any pending refresh first. Genuine reruns are discovered from tmux's primary pane id/process id, rather than by replacing the diff baseline with `starting`. The footer therefore reflects a live rerun immediately after that refresh, while late output cannot reset an already observed exit.

## Event types

### `started`

A new live window or a new run in an existing window appears.

Trigger:

- current snapshot has a `windowId` not present in the previous snapshot;
- or both observations identify the pane and its `paneId` or known `panePid` changed;
- current task is not dead.

Delivery:

- UI status: updated
- UI notice: yes
- conversation message: no
- agent turn: no

`started` is suppressed from conversation messages because helper output usually already shows launch success.

### `exited`

A task is observed as dead.

Triggers:

- a previously running task becomes `dead === true`;
- after baseline, a newly observed task is already dead.
- a known pane id/process id changes and the new run is already dead, including a short rerun between polls after an earlier exit.

Delivery:

- UI status: updated
- UI notice: no
- conversation message: yes
- agent turn: yes, configured `followUp` (default) or `steer`

Messages:

```text
tmux task @12 (task-name) exited with code 0
tmux task @12 (task-name) exited with code 2
tmux task @12 (task-name) exited with unknown code
```

Recent output is included when available, limited to the last few useful lines.

### `notify`

A task emitted a terminal bell.

Triggers:

- hook-maintained bell count increases;
- fallback: tmux `window_bell_flag` changes from false to true;
- after baseline, a newly observed task already has bell state.

Delivery:

- UI status: updated
- UI notice: no
- conversation message: yes
- agent turn: yes, configured `followUp` (default) or `steer`

Message:

```text
tmux task @12 (task-name) sent a terminal notification
```

The hook-maintained counter avoids missing repeated bells when tmux's sticky bell flag remains set.

If the same snapshot observes both a terminal bell and process exit for the same task, the event list keeps the runtime order (`notify` before `exited`) but the conversation/UI text is collapsed into a single line:

```text
tmux task @12 (task-name) sent a terminal notification, then exited with code 0
```

### `input`

A live task appears blocked on an interactive prompt.

Required conditions:

- pane state is known;
- pane id exists;
- task is not dead;
- output preview is unchanged across consecutive polls;
- the same prompt can be extracted from the output.

Prompt examples include:

- `[y/N]`
- `(y/n)`
- `password:`
- `Press Enter to continue`
- `Select an option`
- `choice:`
- `continue?`

Delivery:

- UI status: updated
- UI notice: no
- conversation message: yes
- agent turn: yes, configured `followUp` (default) or `steer`

Message:

```text
tmux task @12 (task-name) is waiting for input: Proceed? [y/N]
```

Repeated input notifications are deduped by `windowId + prompt`. A new live run clears that window's input dedupe state and must establish a stable prompt in its own consecutive snapshots.

### `disappeared`

A previously live window disappears without first being observed as a dead pane.

Common causes:

- user killed the window;
- task slot was replaced;
- tmux session/window changed externally.

Delivery:

- UI status: updated
- UI notice: no
- conversation message: yes
- agent turn: yes, configured `followUp` (default) or `steer`

Messages:

```text
tmux task @12 (task-name) disappeared from session
tmux task @12 (task-name) disappeared from session after the user manually killed it
```

When a window is killed from the `/tmux-tasks` panel, the extension records that `windowId` and annotates the next matching `disappeared` event as user-initiated. Dead-window cleanup does not produce `disappeared`.

## Delivery rules

After every snapshot, `handleActiveSnapshot(...)`:

1. installs the bell hook if needed;
2. diffs the previous and current snapshots; for a task that rings and exits in the same snapshot, semantic event order is `notify` then `exited`;
3. stores the current snapshot as the next baseline;
4. dedupes repeated input events;
5. updates `ctx.ui.setStatus("tmux-task", ...)`: TUI uses compact total/running/failed counts; RPC uses attention-first plain-text counts with parentheses/commas for mixed states and a compact count/label for a single state; `input?` requires the stable input-notification map, bells stay events, and successful exits read `succeeded`, as displayed by T3 Code in its Pi extension status area; both hide empty or missing task sessions. In TUI, a compatible footer emits `tmux-task:open-panel` through `pi.events` on click, and `Alt+T` also opens the task panel;
6. chooses UI notice or conversation message.

Delivery matrix:

| Event set | Delivery | Triggers agent turn? |
|---|---|---|
| only `started` | `ctx.ui.notify(...)` | No |
| `exited` / `notify` / `input` / `disappeared` | `pi.sendMessage(...)` with `[tmux-task notification]` | Yes, configured `followUp` (default) or `steer` |
| historical active sessions at startup | `ctx.ui.notify(...)`, enriched with the Pi session title stored in tmux (`@pi_session_title`) when available | No |
| stale inactive cleanup at startup | `ctx.ui.notify(...)` | No |
| `/tmux-tasks` TUI actions | panel UI or `ctx.ui.notify(...)` | No |

Conversation-visible task event messages include:

```ts
{
  customType: "tmux-task-event",
  details: {
    source: "extension",
    notUserInput: true,
    sessionId,
    sessionName,
    level,
    events,
  }
}
```

Delivery comes from `notificationDelivery` (`PI_TMUX_NOTIFICATION_DELIVERY` > trusted project `.pi/tmux-task.json` > global `tmux-task.json` > `followUp`; see the [README configuration section](../README.md#configuration)). Both modes pass `triggerTurn: true` for conversation-visible events and start a turn when idle. While busy, `followUp` is consumed when the agent chain would stop; `steer` after the current tool batch, before the next model call. Neither interrupts token streaming or a running command. `nextTurn` is intentionally not exposed. The T3 keepalive message always uses `followUp`.

## Event matrix

| Event | Trigger summary | UI status | UI notice | Conversation message | Agent turn |
|---|---|---:|---:|---:|---:|
| `started` | new live `windowId` | yes | yes | no | no |
| `exited` | task becomes dead | yes | no | yes | yes, configured delivery |
| `notify` | bell count/flag changes | yes | no | yes | yes, configured delivery |
| `input` | stable prompt across polls | yes | no | yes | yes, configured delivery |
| `disappeared` | live window disappears | yes | no | yes | yes, configured delivery |

## Important edge cases

- A missing session hides the task overview and produces no events by itself.
- First observation is baseline, not a replay of old state.
- A task without known live pane state cannot produce `input`.
- Dead task output that looks like a prompt cannot produce `input`.
- Dead-window cleanup is expected cleanup, not disappearance.
- Same task name with a different `windowId` is treated as a new task instance.
- Reusing a window and pane is supported through `panePid`. An unchanged dead pane does not produce another exit when its helper output arrives late.
- Multi-pane windows are best-effort and may not perfectly represent complex manual tmux layouts.

This is snapshot-based observation, not an execution journal or an acknowledgement protocol. Multiple runs entirely between observations can only expose the last run. Missing pane identity, OS PID reuse with the same pane id, or tmux server recreation can prevent reliable run distinction. A late hint for a window already removed from the snapshot can still seed an optimistic entry; this fix does not introduce tombstones for deleted windows. First-observation baseline suppression remains intentional.
