import fs from "node:fs";
import { z } from "zod";
import { resolveAll } from "../../globu-core/src/index.js";
import { requireProject, settingsFor } from "./config.js";
import { SUMMARY_LIMIT } from "./handback.js";
import { blockersOf } from "./jira.js";
import { targetOf } from "./projects.js";
import type { WorkerDeps } from "./worker.js";

const Text = z.string().trim().min(1);

const PlannedSchema = z.strictObject({
  summary: Text.max(SUMMARY_LIMIT),
  description: Text,
  repo: Text.optional(),
  labels: z.array(Text).default([]),
  blockedBy: z.array(z.number().int().min(1)).default([]),
  key: Text.optional(),
  linked: z.array(z.number().int().min(1)).default([])
});

const PlanSchema = z.strictObject({
  project: Text,
  issueType: Text.optional(),
  linkType: Text.optional(),
  issues: z.array(PlannedSchema).min(1)
});

type Plan = z.infer<typeof PlanSchema>;

export type FiledIssue = {
  position: number;
  key: string;
  summary: string;
  shard: string;
  blockedBy: string[];
  problems: string[];
};
export type FileResult = { project: string; issues: FiledIssue[] };

function readPlan(file: string): Plan {
  const parsed = PlanSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`);
    throw new Error(`${file} is not a plan of issues:\n${issues.join("\n")}`);
  }
  return parsed.data;
}

function savePlan(file: string, plan: Plan): void {
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
}

function checkOrder(plan: Plan): void {
  for (const [index, planned] of plan.issues.entries()) {
    const later = planned.blockedBy.find((position) => position > index);
    if (later !== undefined) {
      throw new Error(
        `issue ${index + 1} is blocked by issue ${later}, which does not come before it: list the issues in delivery order`
      );
    }
  }
}

function linkTypeOf(deps: WorkerDeps, plan: Plan): string {
  const blocking = deps.config.jira.blockingLinks;
  const wanted = plan.linkType ?? blocking[0];
  if (!blocking.some((type) => type.toLowerCase() === wanted.toLowerCase())) {
    throw new Error(
      `link type "${wanted}" is not in jira.blockingLinks (${blocking.join(", ")}), so no issue would wait`
    );
  }
  return wanted;
}

export async function fileIssues(deps: WorkerDeps, file: string): Promise<FileResult> {
  const { config, jira, io } = deps;
  const plan = readPlan(file);
  const project = requireProject(config, plan.project);
  const issueType = plan.issueType ?? settingsFor(config, project).followUps?.issueType;
  if (issueType === undefined) {
    throw new Error(`the plan names no issueType and project ${project.name} has no followUps.issueType`);
  }
  checkOrder(plan);
  const linkType = linkTypeOf(deps, plan);
  const { shards } = resolveAll();
  const shardOf = plan.issues.map((planned, index) => {
    const target = targetOf(project, planned.repo ?? null, shards);
    if (target.shard === null) throw new Error(`issue ${index + 1}: ${target.problem}`);
    return target.shard;
  });
  const marker = config.jira.repository;
  const problems: string[][] = plan.issues.map(() => []);

  for (const [index, planned] of plan.issues.entries()) {
    if (planned.key !== undefined) {
      io.out(`${planned.key}\tfiled before: ${planned.summary}`);
      continue;
    }
    const markerLabel =
      planned.repo !== undefined && "labelPrefix" in marker ? [`${marker.labelPrefix}${planned.repo}`] : [];
    try {
      planned.key = await jira.createIssue({
        project: plan.project,
        issueType,
        summary: planned.summary,
        description: planned.description,
        labels: [...planned.labels, ...markerLabel]
      });
    } catch (err) {
      throw new Error(
        `issue ${index + 1} not created: ${(err as Error).message}\n${file} keeps the keys filed so far, file it again to go on`
      );
    }
    savePlan(file, plan);
    io.out(`${planned.key}\tfiled: ${planned.summary}`);
    if (planned.repo !== undefined && "field" in marker) {
      try {
        await jira.setField(planned.key, marker.field, planned.repo);
      } catch (err) {
        problems[index].push(`repository marker not set: ${(err as Error).message}`);
      }
    }
  }

  const keyAt = (position: number) => plan.issues[position - 1].key as string;
  for (const [index, planned] of plan.issues.entries()) {
    const key = planned.key as string;
    for (const position of planned.blockedBy.filter((wanted) => !planned.linked.includes(wanted))) {
      try {
        await jira.linkIssues(linkType, keyAt(position), key);
        planned.linked.push(position);
        savePlan(file, plan);
      } catch (err) {
        problems[index].push(`not linked to ${keyAt(position)}: ${(err as Error).message}`);
      }
    }
    if (planned.blockedBy.length === 0) continue;
    const seen = blockersOf(await jira.issue(key), config.jira.blockingLinks).map((blocker) => blocker.key);
    const missing = planned.blockedBy.map(keyAt).filter((blocker) => !seen.includes(blocker));
    if (missing.length > 0) problems[index].push(`Jira does not show it as blocked by ${missing.join(", ")}`);
    else io.out(`${key}\tblocked by ${seen.join(", ")}`);
  }

  const issues = plan.issues.map((planned, index) => ({
    position: index + 1,
    key: planned.key as string,
    summary: planned.summary,
    shard: shardOf[index],
    blockedBy: planned.blockedBy.map(keyAt),
    problems: problems[index]
  }));
  for (const filed of issues) {
    for (const problem of filed.problems) io.out(`${filed.key}\t${problem}`);
  }
  return { project: plan.project, issues };
}
