import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { TmuxSnapshot, TmuxTaskSnapshot } from "./types.ts";
import { computeTmuxSessionName, projectSlugForPath } from "./context.ts";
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
  tmuxInstallBellHook,
  tmuxKillSession,
  tmuxKillWindowById,
  tmuxListSessions,
  tmuxListSessionTitles,
  tmuxSetSessionTitle,
} from "./tmux/commands.ts";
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

type ManagedSession = {
  sessionId: string;
  sessionName: string;
  previousSnapshot: TmuxSnapshot | undefined;
  notifiedInputs: Map<string, string>;
  manuallyKilledWindowIds: Set<string>;
  bellHookInstalled: boolean;
  firstUserMessage: string | undefined;
  syncedTitle: string | undefined;
  panelOpen?: boolean;
};

type StaleSessionNoticeState = {
  inactive: Set<string>;
  active: Set<string>;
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
};

const RUNTIME_KEY = "__pi_tmux_task_runtime__";
const runtime = ((globalThis as Record<string, unknown>)[RUNTIME_KEY] ??= {
  activeSessionId: undefined,
  activePoller: undefined,
  sessions: new Map<string, ManagedSession>(),
  staleNotices: new Map<string, StaleSessionNoticeState>(),
  agentTurns: new Map<string, AgentTurnState>(),
  pollGeneration: 0,
}) as RuntimeState;
// A runtime created by an older version of this extension lacks newer fields.
runtime.agentTurns ??= new Map<string, AgentTurnState>();
runtime.pollGeneration ??= 0;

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
    case "exited":
    case "notify":
      return { type: event.type, task: taskDetails(event.task) };
    case "input":
      return { type: event.type, prompt: event.prompt, task: taskDetails(event.task) };
    case "disappeared":
      return { type: event.type, reason: event.reason, previous: taskDetails(event.previous) };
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
      onManualKill: (task) => session.manuallyKilledWindowIds.add(task.windowId),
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

async function pruneDeadTaskWindows(tasks: TmuxTaskSnapshot[]): Promise<Set<string>> {
  const deadTasks = tasks.filter((task) => task.dead);
  const results = await Promise.all(deadTasks.map(async (task) => ({ task, ok: await tmuxKillWindowById(task.windowId) })));
  return new Set(results.filter((result) => result.ok).map((result) => result.task.windowId));
}

export function taskFromStartedOutput(output: string, expectedSessionName?: string): TmuxTaskSnapshot | undefined {
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(session|window_id|task|cwd)=(.*)$/.exec(line.trim());
    if (match) fields.set(match[1], match[2]);
  }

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

function sessionIdFor(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionId();
}

function sessionNameFor(ctx: ExtensionContext): string {
  return computeTmuxSessionName(ctx.cwd, sessionIdFor(ctx));
}

function ensureManagedSession(ctx: ExtensionContext): ManagedSession {
  const sessionId = sessionIdFor(ctx);
  const existing = runtime.sessions.get(sessionId);
  if (existing) return existing;

  const session: ManagedSession = {
    sessionId,
    sessionName: sessionNameFor(ctx),
    previousSnapshot: undefined,
    notifiedInputs: new Map<string, string>(),
    manuallyKilledWindowIds: new Set<string>(),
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

  const rawEvents = annotateManualKillEvents(diffTmuxSnapshots(session.previousSnapshot, snapshot), session.manuallyKilledWindowIds);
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
      getTmuxTaskMessageOptions(events),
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

function registerStartedTask(ctx: ExtensionContext, startedTask: TmuxTaskSnapshot): void {
  const session = ensureManagedSession(ctx);
  session.previousSnapshot = session.previousSnapshot
    ? { ...session.previousSnapshot, exists: true, tasks: [...session.previousSnapshot.tasks.filter((task) => task.windowId !== startedTask.windowId), startedTask] }
    : { sessionName: session.sessionName, exists: true, tasks: [startedTask], capturedAt: Date.now() };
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
    await cleanUpInactiveCurrentSession(sessionName);
    runtime.sessions.delete(sessionId);
    if (event.reason === "quit") {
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

  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;

    const sessionName = sessionNameFor(ctx);
    event.input.command = [
      `export PI_TMUX_SESSION=${JSON.stringify(sessionName)}`,
      event.input.command,
    ].join("\n");
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" || event.isError) return;
    const output = event.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const session = ensureManagedSession(ctx);
    const startedTask = taskFromStartedOutput(output, session.sessionName);
    if (!startedTask) return;

    connectFooterClick(ctx);
    registerStartedTask(ctx, startedTask);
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
