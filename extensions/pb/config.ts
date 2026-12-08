/**
 * `.pi/pb/config.json`. A key pb doesn't know is named, never ignored silently, and a value of the wrong
 * type falls back to its default with a note, so a typo can't switch a check off unnoticed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PROJECT, SIBLING_NAME, siblingRepo } from "./workspace.ts";
import { STATE_DIR } from "./change.ts";

/** A command setting: "auto" detects it, null disables it, anything else is the command. */
export type CommandSetting = string | null;

export interface RepoCommands {
  format: CommandSetting;
  build: CommandSetting;
  test: CommandSetting;
  lint: CommandSetting;
  /** "auto", or the analyzer commands to run (each gets the changed files appended) */
  analyzers: "auto" | string[];
}

export interface RoleModel {
  model?: string;
  thinking?: string;
}

export interface Config {
  commands: Record<string, RepoCommands>;
  lock: "auto" | "confirm";
  maxAttempts: number;
  commandTimeoutSec: number;
  gateTimeoutSec: number;
  /** a wall clock on one pb_explore or pb_try run, covering the scratch copy as well as the run (0 = none) */
  exploreTimeoutSec: number;
  tryTimeoutSec: number;
  /** the tool calls one pb_explore or pb_try run may make */
  maxResearchSteps: number;
  /** the tool calls one review run may make, before its one final turn to report */
  maxReviewSteps: number;
  /** the sibling repositories (`"../<name>"`) pb measures as part of the workspace */
  workspace: string[];
  /** notify the human when pb asks a question */
  notify: boolean;
  reviewer: RoleModel;
  planner: RoleModel;
  /** pb_explore and pb_try */
  explorer: RoleModel;
  extra: { plan?: string; build?: string; review?: string };
}

export const DEFAULT_REPO_COMMANDS: RepoCommands = { format: "auto", build: "auto", test: "auto", lint: "auto", analyzers: "auto" };

export const DEFAULT_CONFIG: Config = {
  commands: {},
  lock: "auto",
  maxAttempts: 3,
  commandTimeoutSec: 1800,
  gateTimeoutSec: 1800,
  exploreTimeoutSec: 0,
  tryTimeoutSec: 3600,
  maxResearchSteps: 40,
  maxReviewSteps: 60,
  workspace: [],
  notify: true,
  reviewer: {},
  planner: {},
  explorer: {},
  extra: {},
};

const KNOWN = new Set(Object.keys(DEFAULT_CONFIG));

/** An `extra.*` longer than this is warned about (never cut): it is re-sent with every prompt of its role. */
const EXTRA_WARN_CHARS = 4000;

/**
 * Keys a released pb used that the review loop replaced. They are named to the human rather than ignored, and
 * never given a value: a config that still sets one is not an error, it is a note about a rule that no longer
 * exists to obey.
 */
const RETIRED: Record<string, string> = {
  autoFix: "no longer used: the builder of the change fixes the review's P0/P1 findings itself, in the build that made them",
  maxProbes: "no longer used: pb no longer probes a suspected test gap — a gap is a finding the builder writes the missing test for, and the follow-up review checks it",
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const commandSetting = (v: unknown, fallback: CommandSetting, key: string, notes: string[]): CommandSetting => {
  if (v === undefined) return fallback;
  if (v === null) return null;
  if (typeof v === "string" && v.trim() && !/[\u0000-\u001F]/.test(v)) return v.trim();
  notes.push(`${key} must be a command, "auto" or null`);
  return fallback;
};

const roleModel = (v: unknown, key: string, notes: string[]): RoleModel => {
  if (v === undefined) return {};
  if (!isRecord(v)) {
    notes.push(`${key} must be an object { model, thinking }`);
    return {};
  }
  const out: RoleModel = {};
  for (const [k, val] of Object.entries(v)) {
    if ((k === "model" || k === "thinking") && typeof val === "string" && /^[\w./:-]{1,200}$/.test(val)) out[k] = val;
    else notes.push(`${key}.${k} is not a model or thinking level pb knows`);
  }
  return out;
};

const seconds = (v: unknown, fallback: number, key: string, notes: string[]) => {
  if (v === undefined) return fallback;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
  notes.push(`${key} must be a number of seconds (0 = no limit)`);
  return fallback;
};

export function readConfig(cwd: string): { config: Config; notes: string[] } {
  const notes: string[] = [];
  const file = path.join(cwd, STATE_DIR, "config.json");
  let raw: unknown = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      notes.push(`config.json is not valid JSON (${(e as Error).message}): pb uses its defaults`);
      raw = {};
    }
  }
  if (!isRecord(raw)) raw = {};
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (RETIRED[key]) notes.push(`retired key "${key}": ${RETIRED[key]}`);
    else if (!KNOWN.has(key)) notes.push(`unknown key "${key}"`);
  }
  const commands: Record<string, RepoCommands> = {};
  if (isRecord(r.commands)) {
    for (const [repo, value] of Object.entries(r.commands)) {
      if (repo !== PROJECT && !SIBLING_NAME.test(repo)) {
        notes.push(`commands."${repo}": a repository is "." or "../<name>"`);
        continue;
      }
      if (!isRecord(value)) {
        notes.push(`commands."${repo}" must be an object`);
        continue;
      }
      for (const k of Object.keys(value)) if (!(k in DEFAULT_REPO_COMMANDS)) notes.push(`unknown key "commands.${repo}.${k}"`);
      const analyzers = value.analyzers;
      commands[repo] = {
        format: commandSetting(value.format, "auto", `commands."${repo}".format`, notes),
        build: commandSetting(value.build, "auto", `commands."${repo}".build`, notes),
        test: commandSetting(value.test, "auto", `commands."${repo}".test`, notes),
        lint: commandSetting(value.lint, "auto", `commands."${repo}".lint`, notes),
        analyzers:
          analyzers === undefined || analyzers === "auto"
            ? "auto"
            : Array.isArray(analyzers) && analyzers.every((a) => typeof a === "string" && a.trim())
              ? analyzers.map((a) => (a as string).trim())
              : (notes.push(`commands."${repo}".analyzers must be "auto" or a list of commands`), "auto"),
      };
    }
  } else if (r.commands !== undefined) notes.push("commands must be an object keyed by repository");
  const extra: Config["extra"] = {};
  if (isRecord(r.extra)) {
    for (const [k, v] of Object.entries(r.extra)) {
      if ((k === "plan" || k === "build" || k === "review") && typeof v === "string") {
        extra[k] = v;
        // The human's own words are never cut, but they ride every prompt of that role: past this they are
        // most of the prompt, which is worth a note rather than silence.
        if (v.length > EXTRA_WARN_CHARS) notes.push(`extra.${k} is ${v.length} characters: pb appends it to every ${k === "plan" ? "planning turn" : k === "build" ? "build pass" : "reviewer run"} — consider trimming it`);
      } else notes.push(`extra.${k} is not a role pb knows (plan, build, review)`);
    }
  }
  const lock = r.lock === undefined ? "auto" : r.lock === "auto" || r.lock === "confirm" ? r.lock : (notes.push('lock must be "auto" or "confirm"'), "auto");
  const notify = r.notify === undefined || typeof r.notify === "boolean" ? (r.notify ?? true) : (notes.push("notify must be true or false"), true);
  const count = (key: "maxAttempts" | "maxResearchSteps" | "maxReviewSteps", min: number, max = 50) => {
    const v = r[key];
    if (v === undefined) return DEFAULT_CONFIG[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) return v;
    notes.push(`${key} must be a whole number from ${min} to ${max}`);
    return DEFAULT_CONFIG[key];
  };
  // A sibling pb has no reason to measure is a folder of the human's: only a named one is part of the workspace.
  const workspace = (v: unknown): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      notes.push('workspace must be a list of "../<name>" repositories');
      return [];
    }
    const out: string[] = [];
    for (const entry of v) {
      const repo = typeof entry === "string" ? siblingRepo(cwd, entry) : undefined;
      if (!repo) {
        notes.push(`workspace entry ${JSON.stringify(entry)?.slice(0, 60)} is not a git repository beside the project (../<name>)`);
        continue;
      }
      if (!out.includes(repo.name)) out.push(repo.name);
    }
    return out;
  };
  return {
    config: {
      commands,
      lock,
      maxAttempts: count("maxAttempts", 1),
      commandTimeoutSec: seconds(r.commandTimeoutSec, DEFAULT_CONFIG.commandTimeoutSec, "commandTimeoutSec", notes),
      gateTimeoutSec: seconds(r.gateTimeoutSec, DEFAULT_CONFIG.gateTimeoutSec, "gateTimeoutSec", notes),
      exploreTimeoutSec: seconds(r.exploreTimeoutSec, DEFAULT_CONFIG.exploreTimeoutSec, "exploreTimeoutSec", notes),
      tryTimeoutSec: seconds(r.tryTimeoutSec, DEFAULT_CONFIG.tryTimeoutSec, "tryTimeoutSec", notes),
      maxResearchSteps: count("maxResearchSteps", 1, 500),
      maxReviewSteps: count("maxReviewSteps", 10, 200),
      workspace: workspace(r.workspace),
      notify,
      reviewer: roleModel(r.reviewer, "reviewer", notes),
      planner: roleModel(r.planner, "planner", notes),
      explorer: roleModel(r.explorer, "explorer", notes),
      extra,
    },
    notes,
  };
}

export const repoCommands = (config: Config, repo: string): RepoCommands => config.commands[repo] ?? DEFAULT_REPO_COMMANDS;
