import type { TmuxSnapshot, TmuxTaskSnapshot } from "./types.ts";

/**
 * T3 Code releases an idle Pi provider session after 30 minutes and kills the Pi
 * process, which also stops the tmux task poller. While tasks are still running,
 * wake the agent before that deadline so a later task event can still be delivered.
 */
export const T3_KEEPALIVE_IDLE_MS = 20 * 60 * 1000;

/** T3 Code sets this env var on every Pi process it launches. */
export function isRunningUnderT3(env: NodeJS.ProcessEnv, mode: string | undefined): boolean {
  return mode === "rpc" && typeof env.T3CODE_THREAD_ID === "string" && env.T3CODE_THREAD_ID.length > 0;
}

/** Tasks not confirmed dead may still emit events, so they need a live poller. */
export function listKeepaliveTasks(snapshot: TmuxSnapshot | undefined): TmuxTaskSnapshot[] {
  if (!snapshot?.exists) return [];
  return snapshot.tasks.filter((task) => !task.dead);
}

/** Monotonic milliseconds, so a wall-clock rollback cannot postpone the wake. */
export function keepaliveClock(): number {
  return performance.now();
}

/** Agent turn state tracked from `agent_start` / `agent_settled`, in `keepaliveClock()` time. */
export type AgentTurnState = {
  running: boolean;
  /** When the last turn settled, or when the session was activated if none has. */
  lastSettledAt: number;
  /** A keepalive that did not start a turn must not be resent on every poll. */
  lastKeepaliveAt: number | undefined;
};

/**
 * A fresh process starts counting when the session opens, which is also when T3 starts its
 * idle clock. A same-process reload keeps the earlier deadline instead of restarting it,
 * but drops a `running` flag whose `agent_settled` may have gone to the old handlers.
 */
export function resumeAgentTurnState(saved: AgentTurnState | undefined, agentIdle: boolean, now: number): AgentTurnState {
  if (!saved) return { running: false, lastSettledAt: now, lastKeepaliveAt: undefined };
  if (saved.running && agentIdle) return { ...saved, running: false, lastSettledAt: now };
  return saved;
}

export type T3KeepaliveInput = {
  enabled: boolean;
  turn: AgentTurnState;
  /** `ctx.isIdle()`: also false during prompt prep or compaction before `agent_start`. */
  agentIdle: boolean;
  now: number;
  runningTaskCount: number;
  idleMs?: number;
};

export function shouldSendT3Keepalive(input: T3KeepaliveInput): boolean {
  if (!input.enabled || input.turn.running || !input.agentIdle || input.runningTaskCount === 0) return false;
  const idleSince = Math.max(input.turn.lastSettledAt, input.turn.lastKeepaliveAt ?? 0);
  return input.now - idleSince >= (input.idleMs ?? T3_KEEPALIVE_IDLE_MS);
}

// Omit task commands: they may hold expanded secrets, and this text reaches the model as user input.
export function formatT3KeepaliveMessage(tasks: TmuxTaskSnapshot[]): string {
  const lines = tasks.map((task) => `- ${task.windowId} (${task.windowName}): ${task.paneStateKnown ? "running" : "unknown"}`);
  return [`[tmux-task keepalive] ${tasks.length} task(s) still running:`, ...lines].join("\n");
}
