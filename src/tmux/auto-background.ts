import {
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations, truncateTail } from "@earendil-works/pi-coding-agent";
import { resolveSignalExitCode } from "./parse.ts";
export { resolveSignalExitCode };
import {
  tmuxCreateWindow,
  tmuxGetPaneDeadState,
  tmuxInstallBellHook,
  tmuxKillWindowById,
  tmuxListWindows,
  tmuxMoveWindowToSession,
  tmuxPipePane,
  tmuxRenameWindow,
  tmuxRespawnPane,
  tmuxSetPaneHook,
  tmuxSetPaneTitle,
  tmuxSetSessionEnvironment,
  tmuxSetWindowOption,
  tmuxSetWindowRemainOnExit,
  tmuxUnsetPaneHook,
} from "./commands.ts";

export const DEFAULT_AUTO_BACKGROUND_SECONDS = 30;
export const AUTO_BACKGROUND_ENV_VAR = "PI_TMUX_AUTO_BG_SECONDS";
const MAX_TASK_NAME_LENGTH = 40;
const PREVIEW_BUFFER_MAX_BYTES = 32 * 1024;
const PREVIEW_RESULT_MAX_BYTES = 8 * 1024;
const PREVIEW_RESULT_MAX_LINES = 40;
const PIPE_CLOSE_TIMEOUT_MS = 1_000;
const PIPE_DONE_POLL_INTERVAL_MS = 15;
const DONE_POLL_INTERVAL_MS = 50;
const OUTPUT_READ_CHUNK_BYTES = 64 * 1024;
const OUTPUT_DRAIN_SLICE_BYTES = 256 * 1024;

const VALID_TASK_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SKIPPED_ENV_KEYS = new Set([
  // Outer tmux state
  "TMUX",
  "TMUX_PANE",
  // Ephemeral parent shell state
  "SHLVL",
  "_",
  "PWD",
  "OLDPWD",
  // Bash readonly / special built-in variables that error or misbehave when exported
  "UID",
  "EUID",
  "PPID",
  "BASHOPTS",
  "SHELLOPTS",
  "BASH_VERSINFO",
  "GROUPS",
  "HISTCMD",
  "LINENO",
  "RANDOM",
  "SECONDS",
  "FUNCNAME",
  "BASH_ARGC",
  "BASH_ARGV",
  "BASH_LINENO",
  "BASH_SOURCE",
  "BASH_SUBSHELL",
  "BASHPID",
  "EPOCHSECONDS",
  "EPOCHREALTIME",
  "SRANDOM",
]);
const COMPOUND_RUNNER_COMMANDS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "cargo",
  "go",
  "git",
  "docker",
  "kubectl",
  "make",
  "just",
  "uv",
  "pip",
  "python",
  "python3",
  "node",
  "tsx",
  "deno",
  "pytest",
  "vitest",
  "jest",
  "sleep",
]);

const sessionMutexes = new Map<string, Promise<void>>();

async function withSessionMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = sessionMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  sessionMutexes.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (sessionMutexes.get(key) === chained) {
      sessionMutexes.delete(key);
    }
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function computeStagingSessionName(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "session";
  return `_pi-tmux-stage-${safeId}`;
}

export const MAX_TIMER_MS = 2_147_483_647;

/** A valid auto-background threshold in seconds (`0` disables), or `undefined`. */
export function parseAutoBackgroundSeconds(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0 || value * 1000 > MAX_TIMER_MS) return undefined;
  return value;
}

/**
 * Auto-background threshold for the overridden `bash` tool from `PI_TMUX_AUTO_BG_SECONDS` alone.
 * The full precedence (env > project/global `tmux-task.json` > default) lives in `src/config.ts`.
 * This is extension configuration only; it is intentionally not a model-facing tool parameter,
 * because models used a large per-call value to block in the foreground instead of waiting for
 * `[tmux-task notification]`.
 */
export function resolveAutoBackgroundSeconds(
  env: NodeJS.ProcessEnv = process.env,
  fallback = DEFAULT_AUTO_BACKGROUND_SECONDS,
): number {
  const raw = env[AUTO_BACKGROUND_ENV_VAR]?.trim();
  if (!raw) return fallback;
  return parseAutoBackgroundSeconds(Number(raw)) ?? fallback;
}

export function normalizeDisplayCommand(command: string): string {
  return command.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

export function shouldBypassAutoBackground(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;

  // Explicit tmux-task-run helper calls already launch a managed tmux task directly.
  if (/(?:^|[\s;&|()])(?:[^\s"'`]*\/)?(?:tmux-task-run\.sh|pi-tmux-task-run)(?:\s|$)/.test(trimmed)) {
    return true;
  }

  // Simple single-line tmux control commands (capture-pane, send-keys, list-windows, kill-window, etc.)
  // do not benefit from tmux staging and should stay fast and un-nested.
  if (
    /^tmux(?:\s|$)/.test(trimmed) &&
    !/[\r\n]/.test(trimmed) &&
    !/&&|\|\||;|\b(?:sleep|watch|while|for|until)\b/.test(trimmed)
  ) {
    return true;
  }

  return false;
}

export function sanitizeTaskName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, MAX_TASK_NAME_LENGTH);
  if (!cleaned || !VALID_TASK_NAME_RE.test(cleaned)) return undefined;
  return cleaned;
}

function stripLeadingCommandWrappers(command: string): string {
  let rest = command.trim();
  // Drop leading comment lines and blank lines.
  const lines = rest.split(/\r?\n/);
  const firstCodeIndex = lines.findIndex((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith("#");
  });
  if (firstCodeIndex < 0) return "";
  rest = lines.slice(firstCodeIndex).join(" ").trim();

  // Strip common leading prefixes like `cd foo &&`, `export A=1 &&`, `set -e;`, `env FOO=1`.
  for (let i = 0; i < 6; i++) {
    const cdOrExport = /^(?:cd\s+[^;&|\n]+|export\s+[^;&|\n]+|set\s+-[a-zA-Z]+)\s*(?:&&|;)\s*/.exec(rest);
    if (cdOrExport) {
      rest = rest.slice(cdOrExport[0].length).trim();
      continue;
    }
    const envAssign = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/.exec(rest);
    if (envAssign) {
      rest = rest.slice(envAssign[0].length).trim();
      continue;
    }
    break;
  }

  return rest;
}

function tokenizeSimpleShellWords(text: string): string[] {
  const tokens: string[] = [];
  const tokenRe = /'([^']*)'|"([^"]*)"|([^\s;&|()<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    if (value) tokens.push(value);
    if (tokens.length >= 8) break;
  }
  return tokens;
}

export function deriveAutoTaskName(command: string, requestedName?: string): string {
  const explicit = sanitizeTaskName(requestedName);
  if (explicit) return explicit;

  const stripped = stripLeadingCommandWrappers(command);
  const firstSegment = stripped.split(/\s*(?:&&|\|\||;|\|)\s*/)[0] ?? "";
  const tokens = tokenizeSimpleShellWords(firstSegment);
  if (tokens.length === 0) return "bg-task";

  const rawBin = basename(tokens[0]!).replace(/\.(?:sh|mjs|cjs|js|ts|py)$/i, "");
  const bin = sanitizeTaskName(rawBin);
  if (!bin) return "bg-task";

  if (!COMPOUND_RUNNER_COMMANDS.has(bin.toLowerCase())) {
    return bin;
  }

  // Pick the first informative non-flag token (skipping `run` in `npm run build`).
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.startsWith("-")) continue;
    if (token === "run" && ["npm", "pnpm", "yarn", "bun"].includes(bin.toLowerCase())) continue;
    const argName = sanitizeTaskName(basename(token).replace(/\.(?:sh|mjs|cjs|js|ts|py)$/i, ""));
    if (argName) {
      return sanitizeTaskName(`${bin}-${argName}`) ?? bin;
    }
  }

  return bin;
}

export function pickUniqueTaskName(baseName: string, existingNames: ReadonlySet<string>): string {
  const cleanBase = sanitizeTaskName(baseName) ?? "bg-task";
  if (!existingNames.has(cleanBase)) return cleanBase;

  for (let suffix = 2; suffix < 1000; suffix++) {
    const suffixText = `-${suffix}`;
    const trimmedBase = cleanBase.slice(0, MAX_TASK_NAME_LENGTH - suffixText.length).replace(/[-.]+$/, "") || "task";
    const candidate = `${trimmedBase}${suffixText}`;
    if (!existingNames.has(candidate)) return candidate;
  }

  return `${cleanBase.slice(0, MAX_TASK_NAME_LENGTH - 6)}-${Date.now().toString(36).slice(-5)}`;
}

/**
 * Normalizes PTY CRLF (`\r\n`) line endings back to `\n` across arbitrary streaming Buffer chunks
 * without altering standalone carriage returns.
 */
export function createCrlfNormalizer(): {
  push: (chunk: Buffer) => Buffer;
  flush: () => Buffer | undefined;
} {
  let pendingCr = false;

  return {
    push(chunk: Buffer): Buffer {
      if (chunk.length === 0) return chunk;
      const out: number[] = [];
      let i = 0;

      if (pendingCr) {
        pendingCr = false;
        if (chunk[0] === 0x0a) {
          out.push(0x0a);
          i = 1;
        } else {
          out.push(0x0d);
        }
      }

      for (; i < chunk.length; i++) {
        const byte = chunk[i]!;
        if (byte === 0x0d) {
          if (i + 1 < chunk.length) {
            if (chunk[i + 1] === 0x0a) {
              out.push(0x0a);
              i += 1;
            } else {
              out.push(0x0d);
            }
          } else {
            pendingCr = true;
          }
        } else {
          out.push(byte);
        }
      }

      return Buffer.from(out);
    },
    flush(): Buffer | undefined {
      if (!pendingCr) return undefined;
      pendingCr = false;
      return Buffer.from([0x0d]);
    },
  };
}

export function buildPaneEnvScript(env: NodeJS.ProcessEnv, sessionName: string): string {
  const lines: string[] = ["unset TMUX TMUX_PANE"];

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SKIPPED_ENV_KEYS.has(key)) continue;
    if (!VALID_ENV_KEY_RE.test(key)) continue;
    lines.push(`export ${key}=${shellQuote(value)}`);
  }

  lines.push(`export PI_TMUX_SESSION=${shellQuote(sessionName)}`);
  lines.push("export PAGER='cat'");
  lines.push("export GIT_PAGER='cat'");
  lines.push("export MANPAGER='cat'");
  if (env.NO_COLOR === undefined) lines.push("export NO_COLOR='1'");
  if (env.CLICOLOR === undefined) lines.push("export CLICOLOR='0'");

  return `${lines.join("\n")}\n`;
}

export type AutoBackgroundedTaskInfo = {
  sessionName: string;
  windowId: string;
  paneId: string;
  taskName: string;
  cwd: string;
  displayCommand: string;
  backgroundAfterSeconds: number;
  elapsedSeconds: number;
  timeoutSeconds?: number;
  remainingTimeoutMs?: number;
  outputPreview: string;
  outputTruncated: boolean;
};

export class TmuxAutoBackgroundedError extends Error {
  readonly info: AutoBackgroundedTaskInfo;

  constructor(info: AutoBackgroundedTaskInfo) {
    super(`Command moved to tmux background task ${info.windowId} (${info.taskName})`);
    this.name = "TmuxAutoBackgroundedError";
    this.info = info;
  }
}

export function formatAutoBackgroundResult(info: AutoBackgroundedTaskInfo): string {
  const lines = [
    `Command is still running after ${info.backgroundAfterSeconds}s and was moved to a managed tmux background task.`,
    "",
    `session=${info.sessionName}`,
    `window_id=${info.windowId}`,
    `task=${info.taskName}`,
    `cwd=${info.cwd}`,
  ];

  if (info.timeoutSeconds !== undefined) {
    lines.push(`timeout=${info.timeoutSeconds}s`);
  }

  lines.push(
    "",
    info.timeoutSeconds !== undefined
      ? `Do not poll with sleep. The task will be killed automatically if it exceeds the ${info.timeoutSeconds}s timeout; completion, timeout, terminal bell, and input-prompt notifications will arrive automatically as [tmux-task notification].`
      : "Do not poll with sleep. Completion, terminal bell, and input-prompt notifications will arrive automatically as [tmux-task notification].",
    `Inspect output: tmux capture-pane -pt ${info.windowId} -S -120`,
    `Send input: tmux send-keys -t ${info.windowId} '<text>' Enter`,
    `Stop task: tmux kill-window -t ${info.windowId}`,
  );

  const preview = info.outputPreview.trimEnd();
  if (preview) {
    lines.push("", "Output before backgrounding:", preview);
  }

  return lines.join("\n");
}

function appendRollingBuffer(buffer: Buffer, chunk: Buffer, maxBytes: number): Buffer {
  if (chunk.length === 0) return buffer;
  const combined = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
  if (combined.length <= maxBytes) return combined;
  return combined.subarray(combined.length - maxBytes);
}

function readDoneFileSync(donePath: string): { exitCode: number | null } | undefined {
  if (!existsSync(donePath)) return undefined;
  try {
    return parseDoneFileContent(readFileSync(donePath, "utf8"));
  } catch {
    return undefined;
  }
}

export function parseDoneFileContent(content: string): { exitCode: number | null } {
  const firstLine = content.split(/\r?\n/)[0] ?? "";
  const [statusRaw = "", signalRaw = ""] = firstLine.split("\t");
  const trimmed = statusRaw.trim();
  if (trimmed !== "" && Number.isFinite(Number(trimmed))) {
    return { exitCode: Number(trimmed) };
  }
  return { exitCode: resolveSignalExitCode(signalRaw) };
}

export type TmuxAutoBackgroundOptions = {
  sessionId: string;
  sessionName: string;
  backgroundAfterSeconds: number;
  requestedTaskName?: string;
  fallbackOps?: BashOperations;
};

export function createTmuxAutoBackgroundOperations(options: TmuxAutoBackgroundOptions): BashOperations {
  const stagingSession = computeStagingSessionName(options.sessionId);
  const fallbackOps = options.fallbackOps ?? createLocalBashOperations();

  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) {
        throw new Error("aborted");
      }

      try {
        await access(cwd, fsConstants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }

      const startedAt = performance.now();
      const tmpDir = await mkdtemp(join(tmpdir(), "pi-tmux-bash-"));
      const outPath = join(tmpDir, "out.log");
      const pipeDoneTmpPath = join(tmpDir, "pipe-done.tmp");
      const pipeDonePath = join(tmpDir, "pipe-done");
      const envPath = join(tmpDir, "env.sh");
      const cmdPath = join(tmpDir, "cmd.sh");
      const doneHookPath = join(tmpDir, "done-hook.sh");
      const doneTmpPath = join(tmpDir, "done.tmp");
      const donePath = join(tmpDir, "done");

      let windowId: string | undefined;
      let paneId: string | undefined;
      let launched = false;
      let promoted = false;
      let outFd: number | undefined;
      let readOffset = 0;
      let outputFlushed = false;
      let drainImmediate: ReturnType<typeof setImmediate> | undefined;
      let watcher: FSWatcher | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let bgTimer: ReturnType<typeof setTimeout> | undefined;
      let hardTimeoutTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimers = () => {
        if (drainImmediate) {
          clearImmediate(drainImmediate);
          drainImmediate = undefined;
        }
        if (watcher) {
          watcher.close();
          watcher = undefined;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (bgTimer) {
          clearTimeout(bgTimer);
          bgTimer = undefined;
        }
        if (hardTimeoutTimer) {
          clearTimeout(hardTimeoutTimer);
          hardTimeoutTimer = undefined;
        }
      };

      const closeOutFd = () => {
        if (outFd !== undefined) {
          const fd = outFd;
          outFd = undefined;
          try {
            closeSync(fd);
          } catch {
            // Ignore close errors.
          }
        }
      };

      const cleanupStagingAndTmp = async (killWindow: boolean) => {
        clearTimers();
        closeOutFd();
        const targetWindowId = windowId;
        windowId = undefined;
        paneId = undefined;
        if (killWindow && targetWindowId) {
          await tmuxKillWindowById(targetWindowId);
        }
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      };

      try {
        const effectiveEnv = env ?? process.env;
        await Promise.all([
          writeFile(outPath, "", { mode: 0o600 }),
          writeFile(envPath, buildPaneEnvScript(effectiveEnv, options.sessionName), { mode: 0o600 }),
          writeFile(cmdPath, command, { mode: 0o600 }),
          writeFile(
            doneHookPath,
            `#!/bin/sh\n[ "$1" = "$2" ] && [ "$3" = "1" ] || exit 0\nprintf '%s\\t%s\\n' "$4" "$5" > ${shellQuote(doneTmpPath)} 2>/dev/null && mv -f ${shellQuote(doneTmpPath)} ${shellQuote(donePath)} 2>/dev/null || true\n`,
            { mode: 0o700 },
          ),
        ]);

        if (signal?.aborted) {
          throw new Error("aborted");
        }

        const created = await withSessionMutex(stagingSession, () =>
          tmuxCreateWindow(stagingSession, {
            windowName: "stage",
            cwd,
            width: 200,
            height: 50,
            argv: ["sleep", "60"],
          }),
        );
        if (!created) {
          await cleanupStagingAndTmp(false);
          return fallbackOps.exec(command, cwd, { onData, signal, timeout, env });
        }

        windowId = created.windowId;
        paneId = created.paneId;

        if (signal?.aborted) {
          throw new Error("aborted");
        }

        const remainOk = await tmuxSetWindowRemainOnExit(windowId);
        const hookOk = await tmuxSetPaneHook(
          paneId,
          "pane-died",
          `run-shell -b "sh ${shellQuote(doneHookPath)} ${shellQuote(paneId)} '#{pane_id}' '#{pane_dead}' '#{pane_dead_status}' '#{pane_dead_signal}'"`,
        );
        if (!remainOk || !hookOk) {
          await cleanupStagingAndTmp(true);
          return fallbackOps.exec(command, cwd, { onData, signal, timeout, env });
        }

        const normalizer = createCrlfNormalizer();
        let previewBuffer: Buffer = Buffer.alloc(0);
        let totalPreviewBytes = 0;
        const readScratch = Buffer.allocUnsafe(OUTPUT_READ_CHUNK_BYTES);

        const emitNormalized = (buf: Buffer) => {
          if (buf.length === 0) return;
          totalPreviewBytes += buf.length;
          previewBuffer = appendRollingBuffer(previewBuffer, buf, PREVIEW_BUFFER_MAX_BYTES);
          onData(buf);
        };

        // Read from a regular file via non-blocking pread (readSync) so concurrent bash calls
        // never occupy libuv threadpool workers waiting on a blocking FIFO.
        const drainOutput = (maxBytes = OUTPUT_DRAIN_SLICE_BYTES): boolean => {
          if (outFd === undefined) return false;
          let totalRead = 0;
          while (totalRead < maxBytes) {
            let bytesRead = 0;
            try {
              bytesRead = readSync(outFd, readScratch, 0, readScratch.length, readOffset);
            } catch {
              return false;
            }
            if (bytesRead <= 0) return false;
            readOffset += bytesRead;
            totalRead += bytesRead;
            emitNormalized(normalizer.push(readScratch.subarray(0, bytesRead)));
          }
          return true;
        };

        const scheduleDrain = () => {
          if (outFd === undefined) return;
          const hasMore = drainOutput();
          if (hasMore && outFd !== undefined && !drainImmediate) {
            drainImmediate = setImmediate(() => {
              drainImmediate = undefined;
              scheduleDrain();
            });
          }
        };

        const flushRemainingOutput = async () => {
          if (drainImmediate) {
            clearImmediate(drainImmediate);
            drainImmediate = undefined;
          }
          while (drainOutput(OUTPUT_DRAIN_SLICE_BYTES * 2)) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          closeOutFd();
          if (!outputFlushed) {
            outputFlushed = true;
            const trailing = normalizer.flush();
            if (trailing) emitNormalized(trailing);
          }
        };

        const waitForPipeDone = async (interruptSignal?: AbortSignal): Promise<void> => {
          if (existsSync(pipeDonePath) || interruptSignal?.aborted) return;
          await new Promise<void>((resolve) => {
            let finished = false;
            let checkTimer: ReturnType<typeof setInterval> | undefined;
            let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
            let pipeWatcher: FSWatcher | undefined;

            const finish = () => {
              if (finished) return;
              finished = true;
              interruptSignal?.removeEventListener("abort", finish);
              if (checkTimer) clearInterval(checkTimer);
              if (timeoutTimer) clearTimeout(timeoutTimer);
              if (pipeWatcher) pipeWatcher.close();
              resolve();
            };

            const check = () => {
              if (existsSync(pipeDonePath)) finish();
            };

            interruptSignal?.addEventListener("abort", finish, { once: true });
            try {
              pipeWatcher = watch(tmpDir, (_eventType, filename) => {
                if (!filename || filename === "pipe-done") {
                  check();
                }
              });
            } catch {
              // Fallback interval still checks pipeDonePath.
            }
            checkTimer = setInterval(check, PIPE_DONE_POLL_INTERVAL_MS);
            checkTimer.unref?.();
            timeoutTimer = setTimeout(finish, PIPE_CLOSE_TIMEOUT_MS);
            timeoutTimer.unref?.();
            check();
          });
        };

        outFd = openSync(outPath, "r");

        // tmux pipe-pane creates the kernel pipe synchronously before returning, so output
        // produced right after respawn-pane is buffered until cat appends it to out.log.
        const pipeCommand =
          `cat >> ${shellQuote(outPath)}; ` +
          `printf '1\\n' > ${shellQuote(pipeDoneTmpPath)} 2>/dev/null && ` +
          `mv -f ${shellQuote(pipeDoneTmpPath)} ${shellQuote(pipeDonePath)} 2>/dev/null || true`;
        const pipeOk = await tmuxPipePane(paneId, pipeCommand);
        if (!pipeOk) {
          await cleanupStagingAndTmp(true);
          return fallbackOps.exec(command, cwd, { onData, signal, timeout, env });
        }

        if (signal?.aborted) {
          throw new Error("aborted");
        }

        const respawnOk = await tmuxRespawnPane(paneId, cwd, [
          "bash",
          "-c",
          '. "$1" && rm -f -- "$1" && exec bash -- "$2"',
          "_",
          envPath,
          cmdPath,
        ]);
        if (!respawnOk) {
          await cleanupStagingAndTmp(true);
          return fallbackOps.exec(command, cwd, { onData, signal, timeout, env });
        }
        launched = true;

        return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
          let settled = false;
          let promoting = false;

          const finishWithExit = async (exitCode: number | null) => {
            if (settled) return;
            settled = true;
            clearTimers();
            signal?.removeEventListener("abort", onAbort);
            const targetWindowId = windowId;
            windowId = undefined;
            paneId = undefined;
            if (targetWindowId) {
              await tmuxKillWindowById(targetWindowId);
            }
            await waitForPipeDone();
            await flushRemainingOutput();
            await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
            resolve({ exitCode });
          };

          const checkDoneFile = () => {
            if (settled || promoting) return;
            const parsed = readDoneFileSync(donePath);
            if (!parsed) return;
            void finishWithExit(parsed.exitCode);
          };

          const onAbort = () => {
            if (settled || promoting) return;
            settled = true;
            clearTimers();
            signal?.removeEventListener("abort", onAbort);
            void cleanupStagingAndTmp(true).finally(() => reject(new Error("aborted")));
          };

          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });

          try {
            watcher = watch(tmpDir, (_eventType, filename) => {
              if (!filename || filename === "out.log") {
                scheduleDrain();
              }
              if (!filename || filename === "done") {
                checkDoneFile();
              }
            });
          } catch {
            // Fallback interval still drains out.log and checks donePath.
          }
          pollTimer = setInterval(() => {
            scheduleDrain();
            checkDoneFile();
          }, DONE_POLL_INTERVAL_MS);
          pollTimer.unref?.();

          if (timeout !== undefined) {
            hardTimeoutTimer = setTimeout(() => {
              if (settled || promoting) return;
              settled = true;
              clearTimers();
              signal?.removeEventListener("abort", onAbort);
              void cleanupStagingAndTmp(true).finally(() => reject(new Error(`timeout:${timeout}`)));
            }, timeout * 1000);
          }

          bgTimer = setTimeout(() => {
            if (settled || promoting) return;
            promoting = true;
            void (async () => {
              const failDuringPromotion = async (err: Error, killWindow = true) => {
                settled = true;
                clearTimers();
                signal?.removeEventListener("abort", onAbort);
                await cleanupStagingAndTmp(killWindow);
                reject(err);
              };

              // If the process finished right at the threshold, return normally instead of promoting.
              const doneParsed = readDoneFileSync(donePath);
              if (doneParsed) {
                promoting = false;
                await finishWithExit(doneParsed.exitCode);
                return;
              }

              const deadState = await tmuxGetPaneDeadState(windowId!);
              if (deadState?.dead) {
                promoting = false;
                await finishWithExit(deadState.exitCode ?? resolveSignalExitCode(deadState.signal));
                return;
              }

              if (signal?.aborted) {
                await failDuringPromotion(new Error("aborted"));
                return;
              }

              if (timeout !== undefined && performance.now() - startedAt >= timeout * 1000) {
                await failDuringPromotion(new Error(`timeout:${timeout}`));
                return;
              }

              // Unset staging exit hook and detach foreground pipe-pane cleanly.
              await tmuxUnsetPaneHook(paneId!, "pane-died");
              const stoppedPipe = await tmuxPipePane(paneId!);
              if (!stoppedPipe) {
                // pipe-pane fails with "target pane has exited" if the command finished just now.
                const rechecked = await tmuxGetPaneDeadState(windowId!);
                if (rechecked?.dead) {
                  promoting = false;
                  await finishWithExit(rechecked.exitCode ?? resolveSignalExitCode(rechecked.signal));
                  return;
                }
              }

              await waitForPipeDone(signal);
              if (signal?.aborted) {
                await failDuringPromotion(new Error("aborted"));
                return;
              }
              await flushRemainingOutput();

              const displayCommand = normalizeDisplayCommand(command);
              const taskName = await withSessionMutex(options.sessionName, async () => {
                if (signal?.aborted) {
                  throw new Error("aborted");
                }
                if (timeout !== undefined && performance.now() - startedAt >= timeout * 1000) {
                  throw new Error(`timeout:${timeout}`);
                }
                const existingWindows = await tmuxListWindows(options.sessionName);
                const existingNames = new Set(existingWindows.map((w) => w.windowName));
                const chosenName = pickUniqueTaskName(
                  deriveAutoTaskName(command, options.requestedTaskName),
                  existingNames,
                );
                // Configure final window name and metadata in staging BEFORE moving into the
                // watched target session so the poller never observes an intermediate "stage" name.
                await Promise.all([
                  tmuxRenameWindow(windowId!, chosenName),
                  tmuxSetWindowRemainOnExit(windowId!),
                  tmuxSetWindowOption(windowId!, "@pi_task_command", displayCommand),
                  tmuxSetWindowOption(windowId!, "@pi_task_cwd", cwd),
                  tmuxSetPaneTitle(paneId!, displayCommand),
                ]);
                const moved = await tmuxMoveWindowToSession(windowId!, options.sessionName, cwd);
                if (!moved) {
                  throw new Error(`Failed to move tmux window ${windowId} to session ${options.sessionName}`);
                }
                promoted = true;
                await Promise.all([
                  tmuxSetSessionEnvironment(options.sessionName, "PI_TMUX_SESSION", options.sessionName),
                  tmuxInstallBellHook(options.sessionName),
                ]);
                return chosenName;
              });

              if (signal?.aborted) {
                await failDuringPromotion(new Error("aborted"), true);
                return;
              }

              const elapsedMs = performance.now() - startedAt;
              if (timeout !== undefined && elapsedMs >= timeout * 1000) {
                await failDuringPromotion(new Error(`timeout:${timeout}`), true);
                return;
              }

              settled = true;
              clearTimers();
              signal?.removeEventListener("abort", onAbort);
              await rm(tmpDir, { recursive: true, force: true }).catch(() => {});

              const rawPreview = previewBuffer.toString("utf8");
              const truncatedPreview = truncateTail(rawPreview, {
                maxLines: PREVIEW_RESULT_MAX_LINES,
                maxBytes: PREVIEW_RESULT_MAX_BYTES,
              });
              const elapsedSeconds = Math.round(elapsedMs / 100) / 10;
              const remainingTimeoutMs =
                timeout !== undefined ? Math.max(0, Math.round(timeout * 1000 - elapsedMs)) : undefined;

              reject(
                new TmuxAutoBackgroundedError({
                  sessionName: options.sessionName,
                  windowId: windowId!,
                  paneId: paneId!,
                  taskName,
                  cwd,
                  displayCommand,
                  backgroundAfterSeconds: options.backgroundAfterSeconds,
                  elapsedSeconds,
                  timeoutSeconds: timeout,
                  remainingTimeoutMs,
                  outputPreview: truncatedPreview.content,
                  outputTruncated: truncatedPreview.truncated || totalPreviewBytes > PREVIEW_BUFFER_MAX_BYTES,
                }),
              );
            })().catch(async (err) => {
              if (settled) return;
              settled = true;
              clearTimers();
              signal?.removeEventListener("abort", onAbort);
              await cleanupStagingAndTmp(!promoted);
              reject(err);
            });
          }, options.backgroundAfterSeconds * 1000);

          // Drain and check immediately in case the command already wrote output or finished.
          scheduleDrain();
          checkDoneFile();
        });
      } catch (err) {
        if (!launched) {
          await cleanupStagingAndTmp(Boolean(windowId));
        }
        throw err;
      }
    },
  };
}
