import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TmuxPaneInfo, TmuxWindowInfo } from "../types.ts";
import { parseListPanes, parseListWindows, TMUX_FIELD_SEPARATOR } from "./parse.ts";

const BELL_HOOK_NAME = "alert-bell[9010]";
const SESSION_TITLE_OPTION = "@pi_session_title";

const execFileAsync = promisify(execFile);

async function runTmux(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("tmux", args, {
      encoding: "utf8",
      env: { ...process.env, LC_CTYPE: process.env.LC_CTYPE || "C.UTF-8" },
    });
    return { stdout, stderr, code: 0 };
  } catch (error: any) {
    return {
      stdout: error?.stdout ?? "",
      stderr: error?.stderr ?? error?.message ?? "",
      code: error?.code ?? 1,
    };
  }
}

/** Exact session target for session-only tmux commands (`has-session`, `list-windows`, `kill-session`, `set-environment`). */
function exactSessionTarget(sessionName: string): string {
  return `=${sessionName}`;
}

/** Exact session target with trailing colon for tmux commands that also accept window/pane targets (`set-option`, `set-hook`, `list-panes -s`, `new-window`, `move-window`). */
function exactSessionScopeTarget(sessionName: string): string {
  return `=${sessionName}:`;
}

export async function tmuxHasSession(sessionName: string): Promise<boolean> {
  const result = await runTmux(["has-session", "-t", exactSessionTarget(sessionName)]);
  return result.code === 0;
}

export async function tmuxListSessions(): Promise<string[]> {
  const result = await runTmux(["list-sessions", "-F", "#{session_name}"]);
  if (result.code !== 0) return [];
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** tmux session name -> Pi session title stored by `tmuxSetSessionTitle`; sessions without a title are omitted. */
export async function tmuxListSessionTitles(): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const result = await runTmux(["list-sessions", "-F", `#{session_name}${TMUX_FIELD_SEPARATOR}#{${SESSION_TITLE_OPTION}}`]);
  if (result.code !== 0) return titles;

  for (const line of result.stdout.split(/\r?\n/)) {
    const separatorIndex = line.indexOf(TMUX_FIELD_SEPARATOR);
    if (separatorIndex < 0) continue;
    const title = line.slice(separatorIndex + TMUX_FIELD_SEPARATOR.length).trim();
    if (title) titles.set(line.slice(0, separatorIndex), title);
  }
  return titles;
}

export async function tmuxSetSessionTitle(sessionName: string, title: string): Promise<boolean> {
  const result = await runTmux(["set-option", "-t", exactSessionScopeTarget(sessionName), SESSION_TITLE_OPTION, title]);
  return result.code === 0;
}

export async function tmuxListWindows(sessionName: string): Promise<TmuxWindowInfo[]> {
  const result = await runTmux([
    "list-windows",
    "-t",
    exactSessionTarget(sessionName),
    "-F",
    [
      "#{window_name}",
      "#{window_id}",
      "#{window_active}",
      "#{window_panes}",
      "#{window_bell_flag}",
      "#{@pi_tmux_task_bell_count}",
      "#{@pi_task_command}",
      "#{@pi_task_cwd}",
    ].join(TMUX_FIELD_SEPARATOR),
  ]);
  if (result.code !== 0) return [];
  return parseListWindows(result.stdout);
}

export async function tmuxListPanes(sessionName: string): Promise<TmuxPaneInfo[]> {
  const result = await runTmux([
    "list-panes",
    "-s",
    "-t",
    exactSessionScopeTarget(sessionName),
    "-F",
    [
      "#{window_id}",
      "#{window_name}",
      "#{pane_id}",
      "#{pane_dead}",
      "#{pane_dead_status}",
      "#{pane_current_command}",
      "#{pane_title}",
      "#{pane_dead_signal}",
      "#{pane_pid}",
    ].join(TMUX_FIELD_SEPARATOR),
  ]);
  if (result.code !== 0) return [];
  return parseListPanes(result.stdout);
}

export async function tmuxCapturePaneByPaneId(paneId: string, startLine = -40): Promise<string | undefined> {
  const result = await runTmux([
    "capture-pane",
    "-p",
    "-t",
    paneId,
    "-S",
    String(startLine),
  ]);
  if (result.code !== 0) return undefined;
  return result.stdout.trimEnd() || undefined;
}

export async function tmuxCapturePaneByWindowId(windowId: string, startLine = -40): Promise<string | undefined> {
  const result = await runTmux([
    "capture-pane",
    "-p",
    "-t",
    windowId,
    "-S",
    String(startLine),
  ]);
  if (result.code !== 0) return undefined;
  return result.stdout.trimEnd() || undefined;
}

export async function tmuxKillWindowById(windowId: string): Promise<boolean> {
  const result = await runTmux(["kill-window", "-t", windowId]);
  return result.code === 0;
}

export async function tmuxKillSession(sessionName: string): Promise<boolean> {
  const result = await runTmux(["kill-session", "-t", exactSessionTarget(sessionName)]);
  return result.code === 0;
}

export async function tmuxSetWindowRemainOnExit(windowId: string): Promise<boolean> {
  const result = await runTmux(["setw", "-t", windowId, "remain-on-exit", "on"]);
  return result.code === 0;
}

export async function tmuxInstallBellHook(sessionName: string): Promise<boolean> {
  const hookCommand =
    "run-shell 'tmux set-option -w -t \"#{hook_window}\" @pi_tmux_task_bell_count \"#{e|+:#{?@pi_tmux_task_bell_count,#{@pi_tmux_task_bell_count},0},1}\" >/dev/null 2>&1'";
  const result = await runTmux(["set-hook", "-t", exactSessionScopeTarget(sessionName), BELL_HOOK_NAME, hookCommand]);
  return result.code === 0;
}

export async function tmuxIsAvailable(): Promise<boolean> {
  const result = await runTmux(["-V"]);
  return result.code === 0;
}

export type TmuxCreatedWindow = {
  windowId: string;
  paneId: string;
};

function parseCreatedWindow(stdout: string): TmuxCreatedWindow | undefined {
  const line = stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!line) return undefined;
  const [windowId = "", paneId = ""] = line.split(TMUX_FIELD_SEPARATOR);
  if (!windowId || !paneId) return undefined;
  return { windowId, paneId };
}

export async function tmuxCreateWindow(
  sessionName: string,
  options: {
    windowName: string;
    cwd: string;
    width?: number;
    height?: number;
    argv: string[];
  },
): Promise<TmuxCreatedWindow | undefined> {
  const format = `#{window_id}${TMUX_FIELD_SEPARATOR}#{pane_id}`;
  const width = String(options.width ?? 200);
  const height = String(options.height ?? 50);

  const newWindowArgs = [
    "new-window",
    "-d",
    "-P",
    "-F",
    format,
    "-t",
    exactSessionScopeTarget(sessionName),
    "-n",
    options.windowName,
    "-c",
    options.cwd,
    ...options.argv,
  ];
  const existing = await runTmux(newWindowArgs);
  if (existing.code === 0) return parseCreatedWindow(existing.stdout);

  const newSession = await runTmux([
    "new-session",
    "-d",
    "-P",
    "-F",
    format,
    "-s",
    sessionName,
    "-n",
    options.windowName,
    "-c",
    options.cwd,
    "-x",
    width,
    "-y",
    height,
    ...options.argv,
  ]);
  if (newSession.code === 0) return parseCreatedWindow(newSession.stdout);

  // Another concurrent call may have just created the session; retry new-window once.
  const retry = await runTmux(newWindowArgs);
  if (retry.code === 0) return parseCreatedWindow(retry.stdout);
  return undefined;
}

export async function tmuxPipePane(paneId: string, shellCommand?: string): Promise<boolean> {
  const args = shellCommand ? ["pipe-pane", "-t", paneId, shellCommand] : ["pipe-pane", "-t", paneId];
  const result = await runTmux(args);
  return result.code === 0;
}

export async function tmuxSetPaneHook(paneId: string, hookName: string, command: string): Promise<boolean> {
  const result = await runTmux(["set-hook", "-p", "-t", paneId, hookName, command]);
  return result.code === 0;
}

export async function tmuxUnsetPaneHook(paneId: string, hookName: string): Promise<boolean> {
  const result = await runTmux(["set-hook", "-p", "-u", "-t", paneId, hookName]);
  return result.code === 0;
}

export async function tmuxRespawnPane(paneId: string, cwd: string, argv: string[]): Promise<boolean> {
  const result = await runTmux(["respawn-pane", "-k", "-c", cwd, "-t", paneId, ...argv]);
  return result.code === 0;
}

export type TmuxPaneDeadState = {
  dead: boolean;
  exitCode?: number;
  signal?: string;
};

export async function tmuxGetPaneDeadState(windowId: string): Promise<TmuxPaneDeadState | undefined> {
  const format = ["#{pane_dead}", "#{pane_dead_status}", "#{pane_dead_signal}"].join(TMUX_FIELD_SEPARATOR);
  const result = await runTmux(["list-panes", "-t", windowId, "-F", format]);
  if (result.code !== 0) return undefined;
  const line = result.stdout.trim().split(/\r?\n/)[0];
  if (!line) return undefined;
  const [deadFlag = "0", statusRaw = "", signalRaw = ""] = line.split(TMUX_FIELD_SEPARATOR);
  const parsedExit = statusRaw !== "" && Number.isFinite(Number(statusRaw)) ? Number(statusRaw) : undefined;
  return {
    dead: deadFlag === "1",
    exitCode: parsedExit,
    signal: signalRaw || undefined,
  };
}

export async function tmuxMoveWindowToSession(windowId: string, targetSessionName: string, cwd: string): Promise<boolean> {
  const exactScope = exactSessionScopeTarget(targetSessionName);
  if (await tmuxHasSession(targetSessionName)) {
    const moved = await runTmux(["move-window", "-d", "-s", windowId, "-t", exactScope]);
    return moved.code === 0;
  }

  // Create target session, move the live window in, and remove the placeholder window in a single
  // tmux server command sequence so pollers never observe a transient placeholder window.
  const initWindowName = "__pi_init__";
  const atomic = await runTmux([
    "new-session",
    "-d",
    "-s",
    targetSessionName,
    "-n",
    initWindowName,
    "-c",
    cwd,
    "sleep",
    "30",
    ";",
    "move-window",
    "-d",
    "-s",
    windowId,
    "-t",
    exactScope,
    ";",
    "kill-window",
    "-t",
    `${exactScope}=${initWindowName}`,
  ]);
  if (atomic.code === 0) return true;

  // Concurrent promotion may have just created the target session; try moving directly.
  const moved = await runTmux(["move-window", "-d", "-s", windowId, "-t", exactScope]);
  if (moved.code === 0) return true;

  // If new-session succeeded before move-window failed, remove any leftover placeholder window.
  await runTmux(["kill-window", "-t", `${exactScope}=${initWindowName}`]);
  return false;
}

export async function tmuxRenameWindow(windowId: string, name: string): Promise<boolean> {
  const result = await runTmux(["rename-window", "-t", windowId, name]);
  return result.code === 0;
}

export async function tmuxSetWindowOption(windowId: string, option: string, value: string): Promise<boolean> {
  const result = await runTmux(["set-option", "-w", "-t", windowId, option, value]);
  return result.code === 0;
}

export type TmuxWindowPaneProcess = {
  paneId: string;
  pid?: number;
  dead: boolean;
};

export async function tmuxGetWindowPanes(windowId: string): Promise<TmuxWindowPaneProcess[]> {
  const format = ["#{pane_id}", "#{pane_pid}", "#{pane_dead}"].join(TMUX_FIELD_SEPARATOR);
  const result = await runTmux(["list-panes", "-t", windowId, "-F", format]);
  if (result.code !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const [paneId = "", pidRaw = "", deadFlag = "0"] = line.split(TMUX_FIELD_SEPARATOR);
      const parsedPid = pidRaw !== "" && Number.isFinite(Number(pidRaw)) ? Number(pidRaw) : undefined;
      return {
        paneId,
        pid: parsedPid && parsedPid > 0 ? parsedPid : undefined,
        dead: deadFlag === "1",
      };
    });
}

function sendSignalToProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

async function waitForWindowPanesDead(windowId: string, maxWaitMs: number): Promise<"dead" | "missing" | "alive"> {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    const panes = await tmuxGetWindowPanes(windowId);
    if (panes.length === 0) return "missing";
    if (panes.every((pane) => pane.dead)) return "dead";
    if (Date.now() >= deadline) return "alive";
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export type TmuxTerminateWindowOutcome = "missing" | "already-dead" | "terminated" | "killed-window";

/**
 * Terminate all live pane processes in a tmux window while preserving the remain-on-exit window
 * so recent output remains inspectable. Escalates SIGTERM -> SIGKILL -> kill-window as fallback.
 */
export async function tmuxTerminateWindow(
  windowId: string,
  options?: { graceMs?: number },
): Promise<TmuxTerminateWindowOutcome> {
  const graceMs = options?.graceMs ?? 500;
  const panes = await tmuxGetWindowPanes(windowId);
  if (panes.length === 0) return "missing";
  const alivePanes = panes.filter((pane) => !pane.dead);
  if (alivePanes.length === 0) return "already-dead";

  let signaledAny = false;
  for (const pane of alivePanes) {
    if (pane.pid && sendSignalToProcessGroup(pane.pid, "SIGTERM")) {
      signaledAny = true;
    }
  }

  if (!signaledAny) {
    const check = await waitForWindowPanesDead(windowId, 100);
    if (check === "missing") return "missing";
    if (check === "dead") return "already-dead";
  } else {
    const afterTerm = await waitForWindowPanesDead(windowId, graceMs);
    if (afterTerm === "dead") return "terminated";
    if (afterTerm === "missing") return "missing";
  }

  const remainingPanes = (await tmuxGetWindowPanes(windowId)).filter((pane) => !pane.dead);
  if (remainingPanes.length === 0) return "terminated";

  for (const pane of remainingPanes) {
    if (pane.pid) sendSignalToProcessGroup(pane.pid, "SIGKILL");
  }

  const afterKill = await waitForWindowPanesDead(windowId, graceMs);
  if (afterKill === "dead") return "terminated";
  if (afterKill === "missing") return "missing";

  await tmuxKillWindowById(windowId);
  return "killed-window";
}

export async function tmuxSetPaneTitle(paneId: string, title: string): Promise<boolean> {
  const result = await runTmux(["select-pane", "-t", paneId, "-T", title]);
  return result.code === 0;
}

export async function tmuxSetSessionEnvironment(sessionName: string, key: string, value: string): Promise<boolean> {
  const result = await runTmux(["set-environment", "-t", exactSessionTarget(sessionName), key, value]);
  return result.code === 0;
}

