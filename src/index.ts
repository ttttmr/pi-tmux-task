import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TmuxSnapshot, TmuxTaskSnapshot } from "./types.ts";
import { computeTmuxSessionName, projectSlugForPath } from "./context.ts";
import {
  formatTmuxTaskConfigWarnings,
  loadTmuxTaskFileConfig,
  resolveTmuxTaskConfig,
  type TmuxTaskConfig,
  type TmuxTaskConfigLayer,
} from "./config.ts";
import {
  type TmuxTaskEvent,
  diffTmuxSnapshots,
  filterRepeatedInputEvents,
  formatTmuxTaskEvents,
  formatTmuxTaskNotice,
  getTmuxTaskEventLevel,
  getTmuxTaskMessageOptions,
} from "./tmux/events.ts";
import { startTmuxPoller, type TmuxPollerHandle } from "./tmux/poller.ts";
import {
  tmuxGetWindowPanes,
  tmuxInstallBellHook,
  tmuxIsAvailable,
  tmuxKillSession,
  tmuxKillWindowById,
  tmuxListSessions,
  tmuxListSessionTitles,
  tmuxSetSessionTitle,
  tmuxTerminateWindow,
} from "./tmux/commands.ts";
import {
  type AutoBackgroundedTaskInfo,
  MAX_TIMER_MS,
  TmuxAutoBackgroundedError,
  computeStagingSessionName,
  createTmuxAutoBackgroundOperations,
  formatAutoBackgroundResult,
  shouldBypassAutoBackground,
} from "./tmux/auto-background.ts";
import { collectTmuxSnapshot } from "./tmux/snapshot.ts";
import {
  attachPiSessionTitlesToStaleTmuxSessions,
  filterSameProjectTmuxSessions,
  formatStaleTmuxSessionNotice,
  resolvePiSessionTitle,
  summarizeStaleTmuxSessions,
} from "./tmux/stale.ts";
import { showTmuxTasksPanel } from "./ui/tasks-panel.ts";
import {
  type AgentTurnState,
  formatT3KeepaliveMessage,
  isRunningUnderT3,
  keepaliveClock,
  resumeAgentTurnState,
  listKeepaliveTasks,
  shouldSendT3Keepalive,
} from "./t3-keepalive.ts";
import { formatTmuxTasksOverview, formatTmuxTasksRpcOverview } from "./ui/tasks-overview.ts";

type BackgroundTimeoutEntry = {
  timer: ReturnType<typeof setTimeout>;
  seenInSnapshot: boolean;
};

type ManagedSession = {
  sessionId: string;
  sessionName: string;
  previousSnapshot: TmuxSnapshot | undefined;
  notifiedInputs: Map<string, string>;
  manuallyKilledWindowIds: Set<string>;
  backgroundTimeouts: Map<string, BackgroundTimeoutEntry>;
  timedOutWindowSeconds: Map<string, number>;
  bellHookInstalled: boolean;
  firstUserMessage: string | undefined;
  syncedTitle: string | undefined;
  panelOpen?: boolean;
};

type StaleSessionNoticeState = {
  inactive: Set<string>;
  active: Set<string>;
};

type ProcessEnvOwnership = {
  hadOriginal: boolean;
  originalValue: string | undefined;
  appliedValue: string;
};

type RuntimeState = {
  activeSessionId: string | undefined;
  activePoller: TmuxPollerHandle | undefined;
  sessions: Map<string, ManagedSession>;
  staleNotices: Map<string, StaleSessionNoticeState>;
  /**
   * The only copy of agent turn state, keyed by Pi session ID. It is kept apart from `sessions`,
   * which can be dropped and recreated (reload, kill-all) while a poller still holds the old record.
   */
  agentTurns: Map<string, AgentTurnState>;
  /** Bumped whenever the poller stops, so an in-flight callback from an old poller can tell it is stale. */
  pollGeneration: number;
  /** Session IDs that launched at least one staged foreground bash command and may have a staging tmux session to clean up. */
  usedStagingSessions: Set<string>;
  /** Cached once tmux is confirmed available; re-probed if previously false. */
  tmuxAvailable: boolean;
  /** Merged global/project `tmux-task.json` values, loaded on session_start; env overrides per use. */
  fileConfig: TmuxTaskConfigLayer;
  /** Tracks process.env.PI_TMUX_SESSION published for the active session so shutdown restores prior state safely. */
  processEnvOwnership: ProcessEnvOwnership | undefined;
};

const TMUX_SESSION_ENV_VAR = "PI_TMUX_SESSION";
const LAUNCH_CAPABLE_TOOL_NAMES = new Set(["bash", "powershell", "codemode"]);

const RUNTIME_KEY = "__pi_tmux_task_runtime__";
const runtime = ((globalThis as Record<string, unknown>)[RUNTIME_KEY] ??= {
  activeSessionId: undefined,
  activePoller: undefined,
  sessions: new Map<string, ManagedSession>(),
  staleNotices: new Map<string, StaleSessionNoticeState>(),
  agentTurns: new Map<string, AgentTurnState>(),
  pollGeneration: 0,
  usedStagingSessions: new Set<string>(),
  tmuxAvailable: false,
  fileConfig: {},
  processEnvOwnership: undefined,
}) as RuntimeState;
// A runtime created by an older version of this extension lacks newer fields.
runtime.agentTurns ??= new Map<string, AgentTurnState>();
runtime.pollGeneration ??= 0;
runtime.usedStagingSessions ??= new Set<string>();
runtime.tmuxAvailable ??= false;
runtime.fileConfig ??= {};

function currentTmuxTaskConfig(): TmuxTaskConfig {
  return resolveTmuxTaskConfig(runtime.fileConfig, process.env).config;
}

function isProjectTrusted(ctx: ExtensionContext): boolean {
  // Pi honors project-local configuration only after trust; hosts without the API have no trust gate.
  return typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
}

const bashToolParameters = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(
    Type.Number({
      description:
        "Hard timeout in seconds (optional, kills the command if exceeded — enforced both in foreground and after auto-backgrounding)",
    }),
  ),
  taskName: Type.Optional(
    Type.String({
      description: "Optional tmux task name (1-40 chars: letters, numbers, dot, underscore, hyphen) if the command moves to background",
    }),
  ),
});

const bashToolOutputSchema = Type.Object({
  output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
  exit_code: Type.Optional(Type.Number({ description: "Process exit code when finished in foreground" })),
  wall_time_seconds: Type.Number(),
  backgrounded: Type.Optional(Type.Boolean({ description: "True when moved to a managed tmux background task" })),
  session: Type.Optional(Type.String({ description: "Managed tmux session name when backgrounded" })),
  window_id: Type.Optional(Type.String({ description: "Managed tmux window_id when backgrounded" })),
  task: Type.Optional(Type.String({ description: "Managed tmux task name when backgrounded" })),
  timeout: Type.Optional(Type.Number({ description: "Hard timeout in seconds enforced on the backgrounded task" })),
});

async function checkTmuxAvailableCached(): Promise<boolean> {
  if (runtime.tmuxAvailable) return true;
  const available = await tmuxIsAvailable();
  if (available) runtime.tmuxAvailable = true;
  return available;
}

function formatTaskRef(task: TmuxTaskSnapshot): string {
  return `${task.windowId} (${task.windowName})`;
}

function formatSnapshotSummary(sessionName: string, snapshot: TmuxSnapshot): string {
  if (!snapshot.exists) return `tmux session not found: ${sessionName}`;
  if (snapshot.tasks.length === 0) return `tmux session ${snapshot.sessionName} exists, no task windows found`;

  const lines = snapshot.tasks.map((task) => {
    const status = !task.paneStateKnown ? "unknown" : task.dead ? `dead(${task.exitCode ?? "?"})` : "running";
    const command = task.currentCommand ?? "?";
    const cwd = task.taskCwd ? `\t${task.taskCwd}` : "";
    return `${formatTaskRef(task)}\t${command}\t${status}${cwd}`;
  });

  return [`session: ${snapshot.sessionName}`, ...lines].join("\n");
}

function taskDetails(task: TmuxTaskSnapshot) {
  return {
    windowId: task.windowId,
    windowName: task.windowName,
    paneId: task.paneId,
    panePid: task.panePid,
    paneStateKnown: task.paneStateKnown,
    currentCommand: task.currentCommand,
    taskCwd: task.taskCwd,
    dead: task.dead,
    exitCode: task.exitCode,
    bell: task.bell,
    bellCount: task.bellCount,
    outputPreview: task.outputPreview,
  };
}

function eventDetails(event: TmuxTaskEvent) {
  switch (event.type) {
    case "started":
    case "notify":
      return { type: event.type, task: taskDetails(event.task) };
    case "exited":
      return {
        type: event.type,
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.timeoutSeconds !== undefined ? { timeoutSeconds: event.timeoutSeconds } : {}),
        task: taskDetails(event.task),
      };
    case "input":
      return { type: event.type, prompt: event.prompt, task: taskDetails(event.task) };
    case "disappeared":
      return {
        type: event.type,
        reason: event.reason,
        ...(event.timeoutSeconds !== undefined ? { timeoutSeconds: event.timeoutSeconds } : {}),
        previous: taskDetails(event.previous),
      };
  }
}

async function openCurrentTmuxTasksPanel(ctx: ExtensionContext, initialSnapshot?: TmuxSnapshot): Promise<void> {
  if (ctx.mode !== "tui") return;
  const session = ensureManagedSession(ctx);
  if (session.panelOpen) return;
  session.panelOpen = true;
  try {
    const refresh = async () => runtime.activeSessionId === session.sessionId && runtime.activePoller
      ? await runtime.activePoller.refreshNow()
      : await collectTmuxSnapshot(session.sessionName);
    const snapshot = initialSnapshot ?? await refresh();
    if (runtime.activeSessionId !== session.sessionId || runtime.sessions.get(session.sessionId) !== session) return;
    await showTmuxTasksPanel({
      ctx,
      sessionName: session.sessionName,
      initialSnapshot: snapshot,
      refresh,
      onManualKill: (task) => {
        session.manuallyKilledWindowIds.add(task.windowId);
        clearBackgroundTimeout(session, task.windowId);
      },
      onManualKillFailed: (task) => session.manuallyKilledWindowIds.delete(task.windowId),
    });
  } finally {
    session.panelOpen = false;
  }
}

function updateTmuxTasksOverview(
  ctx: ExtensionContext,
  snapshot: TmuxSnapshot | undefined,
  stableInputPrompts?: ReadonlyMap<string, string>,
): void {
  ctx.ui.setWidget("tmux-task", undefined);
  const status = !snapshot?.exists
    ? undefined
    : ctx.mode === "rpc"
      ? formatTmuxTasksRpcOverview(snapshot.tasks, stableInputPrompts)
      : formatTmuxTasksOverview(snapshot.tasks, ctx.mode === "tui" ? ctx.ui.theme : undefined);
  ctx.ui.setStatus("tmux-task", status);
}

export function hasActiveTmuxTasks(snapshot: TmuxSnapshot): boolean {
  if (!snapshot.exists) return false;
  return snapshot.tasks.some((task) => !task.paneStateKnown || !task.dead);
}

export function shouldCleanUpTmuxSessionOnShutdown(snapshot: TmuxSnapshot): boolean {
  return snapshot.exists && !hasActiveTmuxTasks(snapshot);
}

function formatCommandUsage(): string {
  return [
    "Usage:",
    "  /tmux-tasks",
    "  /tmux-tasks prune-dead",
    "  /tmux-tasks kill-all",
    "  /tmux-tasks kill-all --yes   # required in non-UI mode",
  ].join("\n");
}

function removeTasksFromSnapshot(snapshot: TmuxSnapshot | undefined, windowIds: Set<string>): TmuxSnapshot | undefined {
  if (!snapshot || windowIds.size === 0) return snapshot;
  return {
    ...snapshot,
    tasks: snapshot.tasks.filter((task) => !windowIds.has(task.windowId)),
  };
}

export function annotateManualKillEvents(events: TmuxTaskEvent[], manuallyKilledWindowIds: Set<string>): TmuxTaskEvent[] {
  return events.map((event) => {
    if (event.type !== "disappeared" || !manuallyKilledWindowIds.has(event.previous.windowId)) return event;
    manuallyKilledWindowIds.delete(event.previous.windowId);
    return { ...event, reason: "user-killed" as const };
  });
}

export function annotateTimeoutEvents(events: TmuxTaskEvent[], timedOutWindowSeconds: Map<string, number>): TmuxTaskEvent[] {
  return events.map((event) => {
    if (event.type === "exited") {
      const timeoutSeconds = timedOutWindowSeconds.get(event.task.windowId);
      if (timeoutSeconds === undefined) return event;
      timedOutWindowSeconds.delete(event.task.windowId);
      return { ...event, reason: "timeout" as const, timeoutSeconds };
    }
    if (event.type === "disappeared") {
      const timeoutSeconds = timedOutWindowSeconds.get(event.previous.windowId);
      if (timeoutSeconds === undefined) return event;
      timedOutWindowSeconds.delete(event.previous.windowId);
      if (event.reason !== undefined) return event;
      return { ...event, reason: "timeout" as const, timeoutSeconds };
    }
    return event;
  });
}

function clearBackgroundTimeout(session: ManagedSession, windowId: string): void {
  const entry = session.backgroundTimeouts?.get(windowId);
  if (entry) {
    clearTimeout(entry.timer);
    session.backgroundTimeouts.delete(windowId);
  }
}

function clearAllBackgroundTimeouts(session: ManagedSession | undefined): void {
  if (!session?.backgroundTimeouts) return;
  for (const entry of session.backgroundTimeouts.values()) {
    clearTimeout(entry.timer);
  }
  session.backgroundTimeouts.clear();
  session.timedOutWindowSeconds?.clear();
}

function pruneFinishedBackgroundTimeouts(session: ManagedSession, snapshot: TmuxSnapshot): void {
  if (!session.backgroundTimeouts || session.backgroundTimeouts.size === 0) return;
  const tasksById = new Map(snapshot.tasks.map((task) => [task.windowId, task]));
  for (const [windowId, entry] of [...session.backgroundTimeouts.entries()]) {
    const task = tasksById.get(windowId);
    if (task) {
      if (task.dead) {
        clearBackgroundTimeout(session, windowId);
      } else {
        entry.seenInSnapshot = true;
      }
    } else if (entry.seenInSnapshot) {
      clearBackgroundTimeout(session, windowId);
    }
  }
}

function scheduleBackgroundTimeout(
  session: ManagedSession,
  info: AutoBackgroundedTaskInfo,
  seenInSnapshot = false,
): void {
  const { timeoutSeconds } = info;
  if (timeoutSeconds === undefined) return;
  session.backgroundTimeouts ??= new Map();
  session.timedOutWindowSeconds ??= new Map();
  clearBackgroundTimeout(session, info.windowId);

  const delayMs = Math.max(0, info.remainingTimeoutMs ?? Math.round(timeoutSeconds * 1000));
  const timer = setTimeout(() => {
    session.backgroundTimeouts.delete(info.windowId);
    void (async () => {
      const panes = await tmuxGetWindowPanes(info.windowId);
      if (panes.length === 0 || panes.every((pane) => pane.dead)) return;

      session.timedOutWindowSeconds.set(info.windowId, timeoutSeconds);
      const outcome = await tmuxTerminateWindow(info.windowId);
      if (outcome === "missing" || outcome === "already-dead") {
        session.timedOutWindowSeconds.delete(info.windowId);
        return;
      }

      if (runtime.activeSessionId === session.sessionId && runtime.activePoller) {
        await runtime.activePoller.refreshNow();
      }
    })().catch(() => {});
  }, delayMs);
  timer.unref?.();
  session.backgroundTimeouts.set(info.windowId, { timer, seenInSnapshot });
}

async function pruneDeadTaskWindows(tasks: TmuxTaskSnapshot[]): Promise<Set<string>> {
  const deadTasks = tasks.filter((task) => task.dead);
  const results = await Promise.all(deadTasks.map(async (task) => ({ task, ok: await tmuxKillWindowById(task.windowId) })));
  return new Set(results.filter((result) => result.ok).map((result) => result.task.windowId));
}

function applyProcessTmuxSessionEnv(sessionName: string): void {
  const existing = runtime.processEnvOwnership;
  if (!existing) {
    runtime.processEnvOwnership = {
      hadOriginal: Object.hasOwn(process.env, TMUX_SESSION_ENV_VAR),
      originalValue: process.env[TMUX_SESSION_ENV_VAR],
      appliedValue: sessionName,
    };
  } else {
    existing.appliedValue = sessionName;
  }
  process.env[TMUX_SESSION_ENV_VAR] = sessionName;
}

function clearProcessTmuxSessionEnv(expectedSessionName?: string): void {
  const ownership = runtime.processEnvOwnership;
  if (!ownership) return;
  if (expectedSessionName !== undefined && ownership.appliedValue !== expectedSessionName) return;
  if (process.env[TMUX_SESSION_ENV_VAR] === ownership.appliedValue) {
    if (ownership.hadOriginal && ownership.originalValue !== undefined) {
      process.env[TMUX_SESSION_ENV_VAR] = ownership.originalValue;
    } else {
      delete process.env[TMUX_SESSION_ENV_VAR];
    }
  }
  runtime.processEnvOwnership = undefined;
}

function startedTaskFromFields(
  fields: ReadonlyMap<string, string>,
  expectedSessionName?: string,
): TmuxTaskSnapshot | undefined {
  if (expectedSessionName && fields.get("session") !== expectedSessionName) return undefined;

  const windowId = fields.get("window_id");
  const windowName = fields.get("task");
  if (!windowId || !windowName) return undefined;

  return {
    windowId,
    windowName,
    currentCommand: "starting",
    taskCwd: fields.get("cwd"),
    paneStateKnown: false,
    dead: false,
    bell: false,
  };
}

export function tasksFromStartedOutput(output: string, expectedSessionName?: string): TmuxTaskSnapshot[] {
  const byWindowId = new Map<string, TmuxTaskSnapshot>();
  let fields = new Map<string, string>();
  const flush = () => {
    const task = startedTaskFromFields(fields, expectedSessionName);
    if (task) byWindowId.set(task.windowId, task);
    fields = new Map<string, string>();
  };

  for (const line of output.split(/\r?\n/)) {
    const match = /^(session|window_id|task|cwd)=(.*)$/.exec(line.trim());
    if (!match) continue;
    if ((match[1] === "session" && fields.size > 0) || fields.has(match[1])) flush();
    fields.set(match[1], match[2]);
  }
  flush();
  return [...byWindowId.values()];
}

export function taskFromStartedOutput(output: string, expectedSessionName?: string): TmuxTaskSnapshot | undefined {
  return tasksFromStartedOutput(output, expectedSessionName).at(-1);
}

function sessionIdFor(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionId();
}

function sessionNameFor(ctx: ExtensionContext): string {
  return computeTmuxSessionName(ctx.cwd, sessionIdFor(ctx));
}

function ensureManagedSession(ctx: ExtensionContext): ManagedSession {
  const sessionId = sessionIdFor(ctx);
  const existing = runtime.sessions.get(sessionId);
  if (existing) {
    existing.backgroundTimeouts ??= new Map();
    existing.timedOutWindowSeconds ??= new Map();
    return existing;
  }

  const session: ManagedSession = {
    sessionId,
    sessionName: sessionNameFor(ctx),
    previousSnapshot: undefined,
    notifiedInputs: new Map<string, string>(),
    manuallyKilledWindowIds: new Set<string>(),
    backgroundTimeouts: new Map<string, BackgroundTimeoutEntry>(),
    timedOutWindowSeconds: new Map<string, number>(),
    bellHookInstalled: false,
    firstUserMessage: undefined,
    syncedTitle: undefined,
  };
  runtime.agentTurns.set(sessionId, resumeAgentTurnState(runtime.agentTurns.get(sessionId), ctx.isIdle(), keepaliveClock()));
  runtime.sessions.set(sessionId, session);
  return session;
}

function stopActivePoller(): void {
  runtime.pollGeneration += 1;
  runtime.activePoller?.stop();
  runtime.activePoller = undefined;
}

function stopAllPollers(): void {
  stopActivePoller();
  runtime.activeSessionId = undefined;
}

function staleNoticeStateFor(projectSlug: string): StaleSessionNoticeState {
  const existing = runtime.staleNotices.get(projectSlug);
  if (existing) return existing;

  const state = { inactive: new Set<string>(), active: new Set<string>() };
  runtime.staleNotices.set(projectSlug, state);
  return state;
}

export function firstUserMessageText(entries: ReadonlyArray<{ type: string; message?: unknown }>): string | undefined {
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "user") continue;

    const { content } = message;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : [])).join(" ")
        : "";
    if (text.trim()) return text;
  }
  return undefined;
}

// Stale-session notices read this title back from tmux, so a later Pi start never has to parse Pi session files.
async function syncPiSessionTitleToTmux(ctx: ExtensionContext, session: ManagedSession): Promise<void> {
  const name = ctx.sessionManager.getSessionName();
  if (!session.firstUserMessage && !name?.trim()) session.firstUserMessage = firstUserMessageText(ctx.sessionManager.getEntries());

  const title = resolvePiSessionTitle(name, session.firstUserMessage);
  if (!title || title === session.syncedTitle) return;
  if (await tmuxSetSessionTitle(session.sessionName, title)) session.syncedTitle = title;
}

async function cleanUpInactiveCurrentSession(sessionName: string): Promise<void> {
  const snapshot = await collectTmuxSnapshot(sessionName);
  if (shouldCleanUpTmuxSessionOnShutdown(snapshot)) await tmuxKillSession(sessionName);
}

async function cleanAndNotifyStaleProjectSessions(ctx: ExtensionContext, currentSessionName: string): Promise<void> {
  const projectSlug = projectSlugForPath(ctx.cwd);
  const noticeState = staleNoticeStateFor(projectSlug);
  const sessionNames = filterSameProjectTmuxSessions(await tmuxListSessions(), projectSlug, currentSessionName);
  const freshSessionNames = sessionNames.filter((sessionName) => !noticeState.inactive.has(sessionName) && !noticeState.active.has(sessionName));
  if (freshSessionNames.length === 0) return;

  const snapshots = await Promise.all(freshSessionNames.map((sessionName) => collectTmuxSnapshot(sessionName)));
  const plan = summarizeStaleTmuxSessions(snapshots);
  const cleanupResults = await Promise.all(plan.inactive.map(async (sessionName) => ({ sessionName, ok: await tmuxKillSession(sessionName) })));
  const cleaned = cleanupResults.filter((result) => result.ok).map((result) => result.sessionName);

  const active = plan.active.length > 0
    ? attachPiSessionTitlesToStaleTmuxSessions(plan.active, await tmuxListSessionTitles())
    : plan.active;

  for (const sessionName of cleaned) noticeState.inactive.add(sessionName);
  for (const summary of active) noticeState.active.add(summary.sessionName);

  const notice = formatStaleTmuxSessionNotice(projectSlug, cleaned.length, active);
  if (notice) ctx.ui.notify(notice, plan.active.length > 0 ? "warning" : "info");
}

async function handleActiveSnapshot(pi: ExtensionAPI, ctx: ExtensionContext, session: ManagedSession, snapshot: TmuxSnapshot, generation: number): Promise<void> {
  // A session ID alone cannot tell a stopped poller from a same-ID restart after reload.
  const isStale = () => runtime.pollGeneration !== generation || runtime.activeSessionId !== session.sessionId;
  if (isStale()) return;

  if (!snapshot.exists) {
    session.bellHookInstalled = false;
  } else if (!session.bellHookInstalled) {
    session.bellHookInstalled = await tmuxInstallBellHook(session.sessionName);
  }
  if (isStale()) return;
  if (snapshot.exists) await syncPiSessionTitleToTmux(ctx, session);

  if (isStale()) return;

  session.timedOutWindowSeconds ??= new Map();
  pruneFinishedBackgroundTimeouts(session, snapshot);

  const rawEvents = annotateTimeoutEvents(
    annotateManualKillEvents(diffTmuxSnapshots(session.previousSnapshot, snapshot), session.manuallyKilledWindowIds),
    session.timedOutWindowSeconds,
  );
  session.previousSnapshot = snapshot;

  const { events, nextNotifiedInputs } = filterRepeatedInputEvents(rawEvents, snapshot, session.notifiedInputs);
  session.notifiedInputs = nextNotifiedInputs;

  updateTmuxTasksOverview(ctx, snapshot, session.notifiedInputs);

  if (isStale()) return;

  const message = formatTmuxTaskEvents(events);
  if (message) {
    pi.sendMessage(
      {
        customType: "tmux-task-event",
        content: message,
        display: true,
        details: {
          source: "extension",
          notUserInput: true,
          sessionId: session.sessionId,
          sessionName: session.sessionName,
          level: getTmuxTaskEventLevel(events),
          events: events.map(eventDetails),
        },
      },
      getTmuxTaskMessageOptions(events, currentTmuxTaskConfig().notificationDelivery),
    );
    // The event message already wakes the agent, so it doubles as the keepalive.
    return;
  }

  maybeSendT3Keepalive(pi, ctx, session, snapshot);

  const notice = formatTmuxTaskNotice(events);
  if (!notice) return;

  const level = getTmuxTaskEventLevel(events);
  ctx.ui.notify(notice, level);
}

function maybeSendT3Keepalive(pi: ExtensionAPI, ctx: ExtensionContext, session: ManagedSession, snapshot: TmuxSnapshot): void {
  const tasks = listKeepaliveTasks(snapshot);
  const now = keepaliveClock();
  const send = shouldSendT3Keepalive({
    enabled: isRunningUnderT3(process.env, ctx.mode),
    turn: agentTurnFor(session.sessionId),
    agentIdle: ctx.isIdle(),
    now,
    runningTaskCount: tasks.length,
  });
  if (!send) return;

  agentTurnFor(session.sessionId).lastKeepaliveAt = now;
  pi.sendMessage(
    {
      customType: "tmux-task-keepalive",
      content: formatT3KeepaliveMessage(tasks),
      display: true,
      details: {
        source: "extension",
        notUserInput: true,
        sessionId: session.sessionId,
        sessionName: session.sessionName,
        windowIds: tasks.map((task) => task.windowId),
      },
    },
    { triggerTurn: true, deliverAs: "followUp" },
  );
}

function agentTurnFor(sessionId: string): AgentTurnState {
  let turn = runtime.agentTurns.get(sessionId);
  if (!turn) {
    turn = resumeAgentTurnState(undefined, true, keepaliveClock());
    runtime.agentTurns.set(sessionId, turn);
  }
  return turn;
}

function markAgentTurn(ctx: ExtensionContext, running: boolean): void {
  const turn = agentTurnFor(sessionIdFor(ctx));
  turn.running = running;
  if (!running) turn.lastSettledAt = keepaliveClock();
}

type ActiveSession = {
  session: ManagedSession;
  /** The poller this activation started; never another activation's. */
  poller: TmuxPollerHandle;
  /** False once a newer activation or a shutdown has replaced this one. */
  isCurrent: () => boolean;
};

/** Resolves to undefined when a newer activation or a shutdown superseded this one while it awaited. */
async function activateSession(pi: ExtensionAPI, ctx: ExtensionContext): Promise<ActiveSession | undefined> {
  const session = ensureManagedSession(ctx);

  stopActivePoller();
  // Claim the generation before awaiting, so a newer activation or shutdown supersedes this one.
  const generation = runtime.pollGeneration;
  runtime.activeSessionId = session.sessionId;
  applyProcessTmuxSessionEnv(session.sessionName);
  if (!session.bellHookInstalled) {
    session.bellHookInstalled = await tmuxInstallBellHook(session.sessionName);
  }
  const isCurrent = () => runtime.pollGeneration === generation && runtime.activeSessionId === session.sessionId;
  if (!isCurrent()) return undefined;
  const poller = startTmuxPoller(session.sessionName, 2000, (snapshot) => handleActiveSnapshot(pi, ctx, session, snapshot, generation));
  runtime.activePoller = poller;
  updateTmuxTasksOverview(ctx, poller.getLatest() ?? session.previousSnapshot, session.notifiedInputs);
  return { session, poller, isCurrent };
}

function registerStartedTask(ctx: ExtensionContext, startedTask: TmuxTaskSnapshot): boolean {
  const session = ensureManagedSession(ctx);
  clearBackgroundTimeout(session, startedTask.windowId);
  session.timedOutWindowSeconds.delete(startedTask.windowId);
  // Helper output is a launch hint, not current pane state. It may arrive after exit.
  if (session.previousSnapshot?.tasks.some((task) => task.windowId === startedTask.windowId)) return false;
  session.previousSnapshot = session.previousSnapshot
    ? { ...session.previousSnapshot, exists: true, tasks: [...session.previousSnapshot.tasks, startedTask] }
    : { sessionName: session.sessionName, exists: true, tasks: [startedTask], capturedAt: Date.now() };
  return true;
}

export default function (pi: ExtensionAPI) {
  let footerContext: ExtensionContext | undefined;
  let unsubscribeFooterClick: (() => void) | undefined;
  const connectFooterClick = (ctx: ExtensionContext) => {
    footerContext = ctx;
    if (unsubscribeFooterClick) return;
    unsubscribeFooterClick = pi.events.on("tmux-task:open-panel", () => {
      const current = footerContext;
      if (!current || runtime.activeSessionId !== sessionIdFor(current)) return;
      void openCurrentTmuxTasksPanel(current).catch((error) => {
        if (footerContext !== current) return;
        current.ui.notify(`Failed to open tmux tasks panel: ${String(error)}`, "error");
      });
    });
  };

  pi.registerShortcut("alt+t", {
    description: "Open tmux tasks panel",
    handler: (ctx) => openCurrentTmuxTasksPanel(ctx),
  });
  pi.on("session_start", async (_event, ctx) => {
    connectFooterClick(ctx);
    applyProcessTmuxSessionEnv(sessionNameFor(ctx));
    const loaded = await loadTmuxTaskFileConfig({ cwd: ctx.cwd, projectTrusted: isProjectTrusted(ctx) });
    runtime.fileConfig = loaded.layer;
    const { config, warnings } = resolveTmuxTaskConfig(runtime.fileConfig, process.env);
    const configWarning = formatTmuxTaskConfigWarnings([...loaded.warnings, ...warnings]);
    if (configWarning) ctx.ui.notify(configWarning, "warning");
    syncBashTool(config.autoBackgroundSeconds);
    const active = await activateSession(pi, ctx);
    if (!active) return;
    await cleanAndNotifyStaleProjectSessions(ctx, active.session.sessionName);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    unsubscribeFooterClick?.();
    unsubscribeFooterClick = undefined;
    footerContext = undefined;
    const sessionId = sessionIdFor(ctx);
    const sessionName = sessionNameFor(ctx);

    stopActivePoller();
    clearProcessTmuxSessionEnv(event.reason === "quit" ? undefined : sessionName);
    await cleanUpInactiveCurrentSession(sessionName);
    if (runtime.usedStagingSessions.delete(sessionId)) {
      await tmuxKillSession(computeStagingSessionName(sessionId));
    }
    clearAllBackgroundTimeouts(runtime.sessions.get(sessionId));
    runtime.sessions.delete(sessionId);
    if (event.reason === "quit") {
      for (const managed of runtime.sessions.values()) {
        clearAllBackgroundTimeouts(managed);
      }
      const remainingStagingIds = [...runtime.usedStagingSessions];
      runtime.usedStagingSessions.clear();
      await Promise.all(
        remainingStagingIds.map((remainingId) => tmuxKillSession(computeStagingSessionName(remainingId))),
      );
      runtime.sessions.clear();
      runtime.staleNotices.clear();
      runtime.agentTurns.clear();
    }
    if (runtime.activeSessionId === sessionId) runtime.activeSessionId = undefined;
    ctx.ui.setStatus("tmux-task", undefined);
    ctx.ui.setWidget("tmux-task", undefined);
  });

  pi.on("agent_start", async (_event, ctx) => markAgentTurn(ctx, true));
  pi.on("agent_settled", async (_event, ctx) => markAgentTurn(ctx, false));

  let registeredBashThreshold: number | undefined;
  // The threshold is extension configuration (env > project/global tmux-task.json > default), not a
  // model-facing parameter. The tool text names it, so session_start re-registers after loading files.
  const syncBashTool = (configuredAutoBackgroundSeconds: number) => {
    if (typeof pi.registerTool !== "function" || registeredBashThreshold === configuredAutoBackgroundSeconds) return;
    registeredBashThreshold = configuredAutoBackgroundSeconds;
    const autoBackgroundEnabled = configuredAutoBackgroundSeconds > 0;
    pi.registerTool({
      name: "bash",
      label: "bash",
      description: autoBackgroundEnabled
        ? `Execute a bash command in the current working directory. Returns stdout and stderr (truncated to last 2000 lines or 50KB). Commands still running after ${configuredAutoBackgroundSeconds}s are automatically moved to a managed tmux background task so the agent is not blocked; completion, timeout, bell, and input-prompt notifications arrive later as [tmux-task notification]. If timeout is provided, it is enforced as a hard kill deadline both in foreground and after auto-backgrounding.`
        : "Execute a bash command in the current working directory. Returns stdout and stderr (truncated to last 2000 lines or 50KB). If timeout is provided, it is enforced as a hard kill deadline.",
      promptSnippet: autoBackgroundEnabled
        ? `Execute bash commands (ls, grep, find, etc.); commands running longer than ${configuredAutoBackgroundSeconds}s automatically move to a managed tmux background task`
        : "Execute bash commands (ls, grep, find, etc.)",
      promptGuidelines: [
        "You can inspect PI_* environment variables for current model and session details.",
        ...(autoBackgroundEnabled
          ? [
              `Long-running bash commands (>${configuredAutoBackgroundSeconds}s) automatically move to a managed tmux background task; wait for [tmux-task notification] instead of polling with sleep.`,
            ]
          : []),
      ],
      parameters: bashToolParameters,
      outputSchema: bashToolOutputSchema,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        if (params.timeout !== undefined && (!Number.isFinite(params.timeout) || params.timeout <= 0)) {
          throw new Error("Invalid timeout: must be a finite number of seconds");
        }
        if (params.timeout !== undefined && params.timeout * 1000 > MAX_TIMER_MS) {
          throw new Error(`Invalid timeout: maximum is ${Math.floor(MAX_TIMER_MS / 1000)} seconds`);
        }
        const backgroundAfterSeconds = currentTmuxTaskConfig().autoBackgroundSeconds;
        const sessionId = sessionIdFor(ctx);
        const sessionName = sessionNameFor(ctx);
        const cwd = ctx.cwd || process.cwd();
        const shouldStage =
          backgroundAfterSeconds > 0 &&
          (params.timeout === undefined || params.timeout > backgroundAfterSeconds) &&
          !shouldBypassAutoBackground(params.command) &&
          (await checkTmuxAvailableCached());

        const localOps = createLocalBashOperations();
        const operations = shouldStage
          ? (runtime.usedStagingSessions.add(sessionId),
            createTmuxAutoBackgroundOperations({
              sessionId,
              sessionName,
              backgroundAfterSeconds,
              requestedTaskName: params.taskName,
              fallbackOps: localOps,
            }))
          : localOps;

        const bashDef = createBashToolDefinition(cwd, {
          operations,
          spawnHook: ({ command, cwd: spawnCwd, env }) => ({
            command,
            cwd: spawnCwd,
            env: {
              ...env,
              PI_TMUX_SESSION: sessionName,
            },
          }),
        });

        try {
          return await bashDef.execute(
            toolCallId,
            { command: params.command, timeout: params.timeout },
            signal,
            onUpdate,
            ctx,
          );
        } catch (err) {
          if (!(err instanceof TmuxAutoBackgroundedError)) {
            throw err;
          }

          const { info } = err;
          const session = ensureManagedSession(ctx);
          session.bellHookInstalled = true;
          connectFooterClick(ctx);
          const existingTask = session.previousSnapshot?.tasks.find((task) => task.windowId === info.windowId);
          if (!existingTask) {
            registerStartedTask(ctx, {
              windowId: info.windowId,
              windowName: info.taskName,
              paneId: info.paneId,
              currentCommand: info.displayCommand,
              taskCwd: info.cwd,
              paneStateKnown: true,
              dead: false,
              bell: false,
            });
            scheduleBackgroundTimeout(session, info, false);
          } else if (!existingTask.dead) {
            scheduleBackgroundTimeout(session, info, true);
          }
          updateTmuxTasksOverview(ctx, session.previousSnapshot, session.notifiedInputs);
          void syncPiSessionTitleToTmux(ctx, session);
          if (ctx.hasUI) {
            ctx.ui.notify(
              `tmux task ${info.windowId} (${info.taskName}) moved to background after ${info.backgroundAfterSeconds}s`,
              "info",
            );
          }

          const text = formatAutoBackgroundResult(info);
          return {
            content: [{ type: "text", text }],
            details: {
              backgrounded: true,
              session: info.sessionName,
              windowId: info.windowId,
              taskName: info.taskName,
              cwd: info.cwd,
              elapsedSeconds: info.elapsedSeconds,
              ...(info.timeoutSeconds !== undefined ? { timeout: info.timeoutSeconds } : {}),
            },
            structuredContent: {
              output: info.outputPreview,
              truncated: info.outputTruncated,
              wall_time_seconds: info.elapsedSeconds,
              backgrounded: true,
              session: info.sessionName,
              window_id: info.windowId,
              task: info.taskName,
              ...(info.timeoutSeconds !== undefined ? { timeout: info.timeoutSeconds } : {}),
            },
          };
        }
      },
    });
  };
  syncBashTool(currentTmuxTaskConfig().autoBackgroundSeconds);

  pi.on("tool_result", async (event, ctx) => {
    if (!LAUNCH_CAPABLE_TOOL_NAMES.has(event.toolName) || event.isError) return;
    if ((event.details as { backgrounded?: boolean } | undefined)?.backgrounded) return;
    const output = event.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const session = ensureManagedSession(ctx);
    const startedTasks = tasksFromStartedOutput(output, session.sessionName);
    if (startedTasks.length === 0) return;

    connectFooterClick(ctx);
    let needsRefresh = false;
    for (const startedTask of startedTasks) {
      if (!registerStartedTask(ctx, startedTask)) {
        needsRefresh = true;
      }
    }
    if (needsRefresh && runtime.activeSessionId === session.sessionId) {
      // Discover genuine reruns from tmux without rolling back the diff baseline.
      const generation = runtime.pollGeneration;
      const isCurrent = () =>
        runtime.pollGeneration === generation &&
        runtime.activeSessionId === session.sessionId &&
        runtime.sessions.get(session.sessionId) === session;
      try {
        await runtime.activePoller?.refreshNow(true);
      } catch (error) {
        if (!isCurrent()) return;
        throw error;
      }
      if (!isCurrent()) return;
    }
    updateTmuxTasksOverview(ctx, session.previousSnapshot, session.notifiedInputs);
  });

  pi.registerCommand("tmux-tasks", {
    description: "Show and manage tmux tasks for the current Pi session",
    handler: async (args, ctx) => {
      const command = args.trim();
      const active = await activateSession(pi, ctx);
      // Superseded by a newer activation or a shutdown: never act on another activation's tasks.
      if (!active) return;
      const { session, poller, isCurrent } = active;
      const sessionName = session.sessionName;
      const snapshot = await poller.refreshNow();
      if (!isCurrent()) return;

      if (command === "prune-dead") {
        const deadTasks = snapshot.tasks.filter((task) => task.dead);
        if (deadTasks.length === 0) {
          const content = snapshot.exists ? "No dead tmux task windows to prune." : `tmux session not found: ${sessionName}`;
          if (ctx.hasUI) ctx.ui.notify(content, snapshot.exists ? "info" : "warning");
          else pi.sendMessage({ customType: "tmux-task-summary", content, display: true, details: { sessionName, snapshot } });
          return;
        }

        const prunedWindowIds = await pruneDeadTaskWindows(deadTasks);
        const pruned = deadTasks.filter((task) => prunedWindowIds.has(task.windowId));
        const failed = deadTasks.filter((task) => !prunedWindowIds.has(task.windowId));
        session.previousSnapshot = removeTasksFromSnapshot(session.previousSnapshot, prunedWindowIds);
        const content = [
          `Pruned ${pruned.length} dead tmux task window(s) from ${sessionName}.`,
          ...pruned.map((task) => `- ${formatTaskRef(task)}`),
          ...(failed.length > 0 ? [`Failed to prune ${failed.length} window(s):`, ...failed.map((task) => `- ${formatTaskRef(task)}`)] : []),
        ].join("\n");
        if (ctx.hasUI) ctx.ui.notify(content, failed.length > 0 ? "warning" : "info");
        else pi.sendMessage({ customType: "tmux-task-summary", content, display: true, details: { sessionName, pruned, failed } });
        return;
      }

      if (command === "kill-all" || command === "kill-all --yes") {
        if (!snapshot.exists) {
          const content = `tmux session not found: ${sessionName}`;
          if (ctx.hasUI) ctx.ui.notify(content, "warning");
          else pi.sendMessage({ customType: "tmux-task-summary", content, display: true, details: { sessionName, snapshot } });
          return;
        }

        if (snapshot.tasks.length === 0) {
          const content = `tmux session ${sessionName} exists, no task windows found`;
          if (ctx.hasUI) ctx.ui.notify(content, "info");
          else pi.sendMessage({ customType: "tmux-task-summary", content, display: true, details: { sessionName, snapshot } });
          return;
        }

        if (ctx.hasUI && command !== "kill-all --yes") {
          const taskList = snapshot.tasks.map((task) => `- ${task.windowName} ${task.windowId}${task.dead ? " dead" : " running"}`).join("\n");
          const confirmed = await ctx.ui.confirm(
            "Kill all tmux tasks?",
            `Kill the entire tmux task session ${sessionName}?\n\n${taskList}\n\nThis cannot be undone.`,
          );
          if (!confirmed) return;
        } else if (!ctx.hasUI && command !== "kill-all --yes") {
          pi.sendMessage({
            customType: "tmux-task-summary",
            content: `Refusing to kill tmux task session without confirmation. Run /tmux-tasks kill-all --yes to kill ${sessionName}.`,
            display: true,
            details: { sessionName, snapshot },
          });
          return;
        }

        if (!isCurrent()) return;
        for (const task of snapshot.tasks) session.manuallyKilledWindowIds.add(task.windowId);
        const ok = await tmuxKillSession(sessionName);
        if (!ok) {
          for (const task of snapshot.tasks) session.manuallyKilledWindowIds.delete(task.windowId);
        }
        clearAllBackgroundTimeouts(session);
        runtime.sessions.delete(session.sessionId);
        const content = ok ? `Killed tmux task session ${sessionName}.` : `Failed to kill tmux task session ${sessionName}.`;
        if (ctx.hasUI) ctx.ui.notify(content, ok ? "info" : "warning");
        else pi.sendMessage({ customType: "tmux-task-summary", content, display: true, details: { sessionName, killed: ok } });
        return;
      }

      if (command.length > 0) {
        const content = formatCommandUsage();
        if (ctx.hasUI) ctx.ui.notify(content, "warning");
        else pi.sendMessage({ customType: "tmux-task-summary", content, display: true, details: { sessionName } });
        return;
      }

      if (ctx.mode !== "tui") {
        const summary = formatSnapshotSummary(sessionName, snapshot);
        pi.sendMessage({
          customType: "tmux-task-summary",
          content: summary,
          display: true,
          details: { sessionName, snapshot },
        });
        return;
      }

      await openCurrentTmuxTasksPanel(ctx, snapshot);
    },
  });
}
