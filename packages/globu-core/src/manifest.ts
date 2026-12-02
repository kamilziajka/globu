import { z } from "zod";
import { manifestPath } from "./paths.js";
import { readConfig, writeConfig } from "./store.js";

const RootSchema = z.looseObject({
  path: z.string(),
  name: z.string().optional(),
  entry: z.string().optional()
});

const ShardSchema = z.looseObject({
  id: z.string().min(1),
  source: z.object({ type: z.literal("git"), repo: z.string().nullable() }),
  format: z.string(),
  roots: z.array(RootSchema).min(1),
  description: z.string().default(""),
  useWhen: z.string().default(""),
  access: z.literal("read").optional()
});

const ImportSchema = z.object({
  source: z.string().min(1),
  file: z.string().optional(),
  ref: z.string().optional(),
  commit: z.string().optional()
});

const ProjectSchema = z.looseObject({ shards: z.array(z.string()).min(1) });

const ManifestSchema = z.looseObject({
  version: z.number().default(1),
  shards: z.array(ShardSchema).default([]),
  contexts: z.record(z.string(), z.array(z.string()).min(1)).default({}),
  projects: z.record(z.string(), ProjectSchema).optional(),
  always: z.array(z.string()).optional(),
  imports: z.array(ImportSchema).default([])
});

export type Root = z.infer<typeof RootSchema>;
export type Shard = z.infer<typeof ShardSchema>;
export type Project = z.infer<typeof ProjectSchema>;
export type ManifestImport = z.infer<typeof ImportSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;

export function loadManifest(): Manifest {
  return readConfig(manifestPath(), ManifestSchema);
}

export function readManifestFile(filePath: string): Manifest {
  return readConfig(filePath, ManifestSchema);
}

export function saveManifest(manifest: Manifest): void {
  writeConfig(manifestPath(), manifest);
}
