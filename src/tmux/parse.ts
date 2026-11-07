import { constants as osConstants } from "node:os";
import type { TmuxPaneInfo, TmuxWindowInfo } from "../types.ts";

export const TMUX_FIELD_SEPARATOR = "§";

function parseBooleanFlag(value: string): boolean {
  return value === "1";
}

function parseOptionalNumber(value: string): number | undefined {
  if (value === "" || value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveSignalExitCode(signalRaw: string | undefined): number | null {
  const trimmed = signalRaw?.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? 128 + num : 128;
  }
  const upper = trimmed.toUpperCase();
  const key = upper.startsWith("SIG") ? upper : `SIG${upper}`;
  const sigNum = (osConstants.signals as Record<string, number | undefined>)[key];
  return typeof sigNum === "number" ? 128 + sigNum : 128;
}

export function parseListWindows(output: string): TmuxWindowInfo[] {
  return output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const [
        windowName = "",
        windowId = "",
        windowActive = "0",
        windowPanes = "0",
        windowBell = "0",
        bellCount = "",
        taskCommand = "",
        taskCwd = "",
      ] = line.split(TMUX_FIELD_SEPARATOR);
      return {
        windowId,
        windowName,
        windowActive: parseBooleanFlag(windowActive),
        windowPanes: parseOptionalNumber(windowPanes) ?? 0,
        windowBell: parseBooleanFlag(windowBell),
        bellCount: parseOptionalNumber(bellCount),
        taskCommand: taskCommand || undefined,
        taskCwd: taskCwd || undefined,
      };
    });
}

export function parseListPanes(output: string): TmuxPaneInfo[] {
  return output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const [
        windowId = "",
        windowName = "",
        paneId = "",
        paneDead = "0",
        paneDeadStatus = "",
        paneCurrentCommand = "",
        paneTitle = "",
        paneDeadSignal = "",
        panePid = "",
      ] = line.split(TMUX_FIELD_SEPARATOR);
      const parsedStatus = parseOptionalNumber(paneDeadStatus);
      const exitCode = parsedStatus ?? resolveSignalExitCode(paneDeadSignal) ?? undefined;
      return {
        windowId,
        windowName,
        paneId,
        panePid: parseOptionalNumber(panePid),
        dead: parseBooleanFlag(paneDead),
        exitCode,
        currentCommand: paneCurrentCommand || undefined,
        paneTitle: paneTitle || undefined,
      };
    });
}
