import { DENIED_TOOLS } from "./config.js";
import type { DeniedCall } from "./runs.js";
import type { UsageWindow } from "./subscription.js";

export type ClaudeInvocation = {
  prompt: string;
  runDir: string;
  maxTurns: number;
  maxBudgetUsd: number;
  allowedTools: string[];
  model?: string;
  pluginDir?: string;
};

export const BACKGROUND_CAP_MS = 2 * 60 * 60_000;
export const LONGEST_TIMEOUT_MS = 2_147_483_647;

export function backgroundCap(timeoutMs: number): number {
  return Math.min(Math.max(BACKGROUND_CAP_MS, timeoutMs), LONGEST_TIMEOUT_MS);
}

export function backgroundEnv(timeoutMs: number): NodeJS.ProcessEnv {
  return timeoutMs > BACKGROUND_CAP_MS ? { BASH_MAX_TIMEOUT_MS: String(backgroundCap(timeoutMs)) } : {};
}

export function claudeArgs(invocation: ClaudeInvocation): string[] {
  return [
    "-p",
    invocation.prompt,
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    ...invocation.allowedTools,
    "--disallowedTools",
    ...DENIED_TOOLS,
    "--add-dir",
    invocation.runDir,
    "--max-turns",
    String(invocation.maxTurns),
    "--max-budget-usd",
    String(invocation.maxBudgetUsd),
    "--output-format",
    "stream-json",
    "--verbose",
    ...(invocation.model === undefined ? [] : ["--model", invocation.model]),
    ...(invocation.pluginDir === undefined ? [] : ["--plugin-dir", invocation.pluginDir])
  ];
}

export function implementPrompt(skill: string, briefFile: string, handbackFile: string): string {
  return `Implement the issue described in ${briefFile} with the ${skill} skill. Write the handback to ${handbackFile}.`;
}

export function repairPrompt(briefFile: string, handbackFile: string): string {
  return `Repair the pull request described in ${briefFile}: resolve what it lists, run the tests and commit. Write a short note on what you did to ${handbackFile}.`;
}

export function reviewPrompt(briefFile: string, handbackFile: string): string {
  return `Act on the review findings described in ${briefFile}: judge each one, fix what is real, run the tests and commit. Write the handback to ${handbackFile}, naming what you fixed and which findings you did not act on and why.`;
}

export type ClaudeSummary = {
  subtype: string | null;
  isError: boolean;
  costUsd: number;
  turns: number;
  result: string | null;
  blocked: string[];
  failedTools: string[];
  denied: DeniedCall[];
  durationMs: number;
  apiMs: number;
  segments: number;
  usage: UsageWindow[];
  model: string | null;
};

type RateWindow = { status?: string; utilization?: number; resetsAt?: number };
type RateLimitInfo = RateWindow & { rateLimitType?: string; unifiedWindows?: Record<string, RateWindow> };
type Denial = { tool_name: string; tool_use_id?: string; tool_input?: Record<string, unknown> };
type ToolResult = { type: string; content?: unknown; is_error?: boolean; tool_use_id?: string };
type StreamEvent = {
  type: string;
  subtype?: string;
  model?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  num_turns?: number;
  result?: string;
  duration_ms?: number;
  duration_api_ms?: number;
  permission_denials?: Denial[];
  rate_limit_info?: RateLimitInfo;
  message?: { content?: ToolResult[] };
};

const GUARD_MESSAGE = /shard "[^"]+"/;
const DONT_ASK = /running in don't ask mode/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: { type?: string }) => part.type === "text")
    .map((part: { text: string }) => part.text)
    .join("\n");
}

function deniedCall(denial: Denial): string {
  const input = denial.tool_input ?? {};
  const what = typeof input.command === "string" ? input.command : JSON.stringify(input);
  return `${denial.tool_name}: ${what}`;
}

function bashRule(rule: string): RegExp | null {
  const match = /^Bash(?:\((.*)\))?$/s.exec(rule);
  if (match === null) return null;
  const glob = (match[1] ?? "*").replace(/:\*$/, "*");
  const pattern = glob
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${pattern}$`, "s");
}

function coveringRules(command: string, allowedTools: string[]): string[] | null {
  const rules = allowedTools.flatMap((rule) => {
    const pattern = bashRule(rule);
    return pattern === null ? [] : [{ rule, pattern }];
  });
  const found = command
    .split(/&&|\|\||;|\|/)
    .map((part) => part.trim())
    .map((part) => rules.find(({ pattern }) => pattern.test(part))?.rule);
  return found.includes(undefined) ? null : [...new Set(found as string[])];
}

const UNCHECKED =
  " The allow rules of the person's own Claude Code settings, which claude.configDir: user adds, are not checked.";

function denialOf(denial: Denial, errors: Map<string, string>, allowedTools: string[], userRules: boolean): DeniedCall {
  const call = deniedCall(denial);
  const text = errors.get(denial.tool_use_id ?? "");
  if (text === undefined) return { call };
  const reason = text.split(" IMPORTANT: ")[0].trim();
  const command = denial.tool_input?.command;
  if (denial.tool_name !== "Bash" || typeof command !== "string" || !DONT_ASK.test(reason)) return { call, reason };
  const rules = coveringRules(command, allowedTools);
  const note =
    rules === null
      ? `No rule in allowedTools covers the command.${userRules ? UNCHECKED : ""}`
      : `The command is covered by ${rules.join(" and ")} in allowedTools, so the likely cause is a path outside the run's directories.`;
  return { call, reason, note };
}

function withDenials(known: DeniedCall[], reported: DeniedCall[]): DeniedCall[] {
  const cumulative = known.every((denied, index) => reported[index]?.call === denied.call);
  return cumulative ? reported : [...known, ...reported];
}

function usageOf(info: RateLimitInfo): UsageWindow[] {
  const named = info.unifiedWindows ?? (info.rateLimitType === undefined ? {} : { [info.rateLimitType]: info });
  return Object.entries(named).flatMap(([window, figure]) => {
    const rejected = (figure.status ?? info.status) === "rejected";
    if (figure.resetsAt === undefined || (figure.utilization === undefined && !rejected)) return [];
    const utilization = rejected ? 1 : (figure.utilization as number);
    return [{ window, utilization, resetsAt: new Date(figure.resetsAt * 1000).toISOString() }];
  });
}

function parseLine(line: string): StreamEvent | null {
  try {
    return JSON.parse(line) as StreamEvent;
  } catch {
    return null;
  }
}

function initModel(event: StreamEvent | null): string | undefined {
  return event?.type === "system" && event.subtype === "init" ? event.model : undefined;
}

export type Progress = { turns: number; costUsd: number; model?: string };

export function progressOf(jsonl: string): Progress {
  let done = 0;
  let open = 0;
  let costUsd = 0;
  let model: string | undefined;
  for (const line of jsonl.split("\n")) {
    const event = parseLine(line);
    model = initModel(event) ?? model;
    if (event?.type === "assistant") open += 1;
    if (event?.type !== "result") continue;
    done += event.num_turns ?? 0;
    open = 0;
    costUsd = event.total_cost_usd ?? costUsd;
  }
  return { turns: done + open, costUsd, ...(model === undefined ? {} : { model }) };
}

export function summarizeStream(jsonl: string, allowedTools: string[] = [], userRules = false): ClaudeSummary {
  const summary: ClaudeSummary = {
    subtype: null,
    isError: false,
    costUsd: 0,
    turns: 0,
    result: null,
    blocked: [],
    failedTools: [],
    denied: [],
    durationMs: 0,
    apiMs: 0,
    segments: 0,
    usage: [],
    model: null
  };
  const errors = new Map<string, string>();
  for (const line of jsonl.split("\n")) {
    const event = parseLine(line);
    if (event === null) continue;
    summary.model = initModel(event) ?? summary.model;
    if (event.type === "result") {
      summary.subtype = event.subtype ?? null;
      summary.isError = event.is_error === true;
      summary.costUsd = event.total_cost_usd ?? summary.costUsd;
      summary.turns += event.num_turns ?? 0;
      summary.result = event.result ?? null;
      const reported = (event.permission_denials ?? []).map((denial) =>
        denialOf(denial, errors, allowedTools, userRules)
      );
      summary.denied = withDenials(summary.denied, reported);
      summary.durationMs += event.duration_ms ?? 0;
      summary.apiMs = event.duration_api_ms ?? summary.apiMs;
      summary.segments += 1;
      continue;
    }
    if (event.type === "rate_limit_event") {
      const usage = usageOf(event.rate_limit_info ?? { status: "allowed" });
      if (usage.length > 0) summary.usage = usage;
      continue;
    }
    for (const part of event.message?.content ?? []) {
      if (part.type !== "tool_result" || part.is_error !== true) continue;
      const text = textOf(part.content);
      if (part.tool_use_id !== undefined) errors.set(part.tool_use_id, text);
      (GUARD_MESSAGE.test(text) ? summary.blocked : summary.failedTools).push(text);
    }
  }
  return summary;
}
