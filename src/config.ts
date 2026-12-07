import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  AUTO_BACKGROUND_ENV_VAR,
  DEFAULT_AUTO_BACKGROUND_SECONDS,
  MAX_TIMER_MS,
  parseAutoBackgroundSeconds,
} from "./tmux/auto-background.ts";

/**
 * Extension-owned configuration, layered as: environment variables > trusted project
 * `.pi/tmux-task.json` > global `<agent dir>/tmux-task.json` > built-in defaults.
 * Files are read on `session_start` (including `/reload`); environment variables are read per use.
 */
export type NotificationDelivery = "followUp" | "steer";

export type TmuxTaskConfig = {
  notificationDelivery: NotificationDelivery;
  /** Seconds before a still-running `bash` call moves into a tmux task; `0` disables. */
  autoBackgroundSeconds: number;
};

export type TmuxTaskConfigLayer = Partial<TmuxTaskConfig>;

export const TMUX_TASK_CONFIG_FILE = "tmux-task.json";
export const NOTIFICATION_DELIVERY_ENV_VAR = "PI_TMUX_NOTIFICATION_DELIVERY";
export const DEFAULT_NOTIFICATION_DELIVERY: NotificationDelivery = "followUp";
export const DEFAULT_TMUX_TASK_CONFIG: TmuxTaskConfig = {
  notificationDelivery: DEFAULT_NOTIFICATION_DELIVERY,
  autoBackgroundSeconds: DEFAULT_AUTO_BACKGROUND_SECONDS,
};

const KNOWN_CONFIG_KEYS = new Set<string>(["notificationDelivery", "autoBackgroundSeconds"]);
const DELIVERY_PROBLEM = 'notificationDelivery must be "followUp" or "steer"';
const SECONDS_PROBLEM = `autoBackgroundSeconds must be a number of seconds from 0 (disabled) to ${Math.floor(MAX_TIMER_MS / 1000)}`;

export function parseNotificationDelivery(value: unknown): NotificationDelivery | undefined {
  return value === "followUp" || value === "steer" ? value : undefined;
}

/** Parse one JSON layer. Invalid or unknown fields are reported and skipped; valid fields still apply. */
export function parseTmuxTaskConfigLayer(value: unknown): { layer: TmuxTaskConfigLayer; problems: string[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { layer: {}, problems: ["expected a JSON object"] };
  }
  const raw = value as Record<string, unknown>;
  const layer: TmuxTaskConfigLayer = {};
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) problems.push(`unknown key "${key}" ignored`);
  }
  if (Object.hasOwn(raw, "notificationDelivery")) {
    const delivery = parseNotificationDelivery(raw.notificationDelivery);
    if (delivery) layer.notificationDelivery = delivery;
    else problems.push(DELIVERY_PROBLEM);
  }
  if (Object.hasOwn(raw, "autoBackgroundSeconds")) {
    const seconds = typeof raw.autoBackgroundSeconds === "number" ? parseAutoBackgroundSeconds(raw.autoBackgroundSeconds) : undefined;
    if (seconds !== undefined) layer.autoBackgroundSeconds = seconds;
    else problems.push(SECONDS_PROBLEM);
  }
  return { layer, problems };
}

async function readConfigFile(path: string): Promise<{ layer: TmuxTaskConfigLayer; warnings: string[] }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { layer: {}, warnings: [] };
    return { layer: {}, warnings: [`${path}: cannot read file: ${String(error)}`] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { layer: {}, warnings: [`${path}: invalid JSON: ${String(error)}`] };
  }
  const { layer, problems } = parseTmuxTaskConfigLayer(value);
  return { layer, warnings: problems.map((problem) => `${path}: ${problem}`) };
}

export function globalTmuxTaskConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, TMUX_TASK_CONFIG_FILE);
}

export function projectTmuxTaskConfigPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, TMUX_TASK_CONFIG_FILE);
}

/**
 * Merge global and project files. The project file is honored only for trusted projects,
 * like Pi's own project configuration. There is no parent-directory lookup.
 */
export async function loadTmuxTaskFileConfig(options: {
  cwd: string;
  agentDir?: string;
  projectTrusted?: boolean;
}): Promise<{ layer: TmuxTaskConfigLayer; warnings: string[] }> {
  const global = await readConfigFile(globalTmuxTaskConfigPath(options.agentDir));
  const projectPath = projectTmuxTaskConfigPath(options.cwd);
  const project = await readConfigFile(projectPath);
  if (options.projectTrusted === false) {
    const ignored = Object.keys(project.layer).length > 0 || project.warnings.length > 0;
    return {
      layer: global.layer,
      warnings: [...global.warnings, ...(ignored ? [`${projectPath}: ignored because this project is not trusted`] : [])],
    };
  }
  return { layer: { ...global.layer, ...project.layer }, warnings: [...global.warnings, ...project.warnings] };
}

function readEnvLayer(env: NodeJS.ProcessEnv): { layer: TmuxTaskConfigLayer; warnings: string[] } {
  const layer: TmuxTaskConfigLayer = {};
  const warnings: string[] = [];
  const delivery = env[NOTIFICATION_DELIVERY_ENV_VAR]?.trim();
  if (delivery) {
    const parsed = parseNotificationDelivery(delivery);
    if (parsed) layer.notificationDelivery = parsed;
    else warnings.push(`${NOTIFICATION_DELIVERY_ENV_VAR}=${JSON.stringify(delivery)}: must be "followUp" or "steer"; ignored`);
  }
  const seconds = env[AUTO_BACKGROUND_ENV_VAR]?.trim();
  if (seconds) {
    const parsed = parseAutoBackgroundSeconds(Number(seconds));
    if (parsed !== undefined) layer.autoBackgroundSeconds = parsed;
    else warnings.push(`${AUTO_BACKGROUND_ENV_VAR}=${JSON.stringify(seconds)}: must be seconds from 0 to ${Math.floor(MAX_TIMER_MS / 1000)}; ignored`);
  }
  return { layer, warnings };
}

/** Effective configuration: valid environment values override the merged file layer. */
export function resolveTmuxTaskConfig(
  fileLayer: TmuxTaskConfigLayer = {},
  env: NodeJS.ProcessEnv = process.env,
): { config: TmuxTaskConfig; warnings: string[] } {
  const envLayer = readEnvLayer(env);
  return { config: { ...DEFAULT_TMUX_TASK_CONFIG, ...fileLayer, ...envLayer.layer }, warnings: envLayer.warnings };
}

export function formatTmuxTaskConfigWarnings(warnings: string[]): string | undefined {
  if (warnings.length === 0) return undefined;
  return [`tmux-task configuration problems (invalid values are ignored; fix and /reload):`, ...warnings.map((w) => `- ${w}`)].join("\n");
}
