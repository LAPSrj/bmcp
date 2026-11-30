import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { BugherdClient } from "./bugherd-client.js";
import type { Task, Comment, Column, TaskAttachment, Organization, Project, ProjectSummary } from "./bugherd-client.js";
import { DEFAULT_PROFILE, SetupError, resolveCredentials, type Credentials, type Env } from "./profiles.js";

// ── Config: env, then *_FILE, then the profile's file ───────

const numEnv = (v: string | undefined) => (v ? Number(v) : undefined);

export interface Config extends Credentials {
  maxConcurrency?: number;
  maxRetryDelayMs?: number;
  maxRetries?: number;
}

/** Throws SetupError when the profile's key or project ID is missing. */
export function loadConfig(env: Env, profile: string): Config {
  return {
    ...resolveCredentials(env, profile),
    maxConcurrency: numEnv(env.BUGHERD_MAX_CONCURRENT_REQUESTS),
    maxRetryDelayMs: numEnv(env.BUGHERD_MAX_RETRY_DELAY_MS),
    maxRetries: numEnv(env.BUGHERD_MAX_RETRIES),
  };
}

/**
 * For scripts: the BUGHERD_PROFILE profile and the BUGHERD_PROJECT_ID project,
 * exiting with the fix when either is missing.
 */
export function resolveConfig(env: Env = process.env): Config & { projectId: string } {
  try {
    const config = loadConfig(env, env.BUGHERD_PROFILE?.trim() || DEFAULT_PROFILE);
    if (!config.projectId) {
      throw new SetupError("No BugHerd project: set BUGHERD_PROJECT_ID (or BUGHERD_PROJECT_ID_FILE) to the project's ID.");
    }
    return { ...config, projectId: config.projectId };
  } catch (e) {
    if (!(e instanceof SetupError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

export function columnLabels(env: Env): ColumnLabels {
  return {
    pending: env.BUGHERD_COLUMN_PENDING || undefined,
    inProgress: env.BUGHERD_COLUMN_IN_PROGRESS || undefined,
    done: env.BUGHERD_COLUMN_DONE || undefined,
  };
}

export function createClient(config: Config, env: Env = process.env): BugherdClient {
  return new BugherdClient({
    apiKey: config.apiKey,
    projectId: config.projectId,
    columnLabels: columnLabels(env),
    maxConcurrency: config.maxConcurrency,
    maxRetryDelayMs: config.maxRetryDelayMs,
    maxRetries: config.maxRetries,
    defaultAuthor: { userId: config.userId, email: config.userEmail },
  });
}

// ── Label resolution ────────────────────────────────────────

type ColumnLabels = BugherdClient["columnLabels"];

export function resolveStatus(client: { columnLabels: ColumnLabels }, input: string): string {
  const lower = input.toLowerCase();
  const labels = client.columnLabels;
  if (labels.pending && (lower === "pending" || lower === labels.pending.toLowerCase())) {
    return labels.pending;
  }
  if (labels.inProgress && (lower === "in_progress" || lower === "in progress" || lower === labels.inProgress.toLowerCase())) {
    return labels.inProgress;
  }
  if (labels.done && (lower === "done_label" || lower === "done" || lower === labels.done.toLowerCase())) {
    return labels.done;
  }
  return input;
}

export function labelHint(client: { columnLabels: ColumnLabels }): string {
  const labels = client.columnLabels;
  const parts: string[] = [];
  if (labels.pending) parts.push(`"pending" → "${labels.pending}"`);
  if (labels.inProgress) parts.push(`"in_progress" → "${labels.inProgress}"`);
  if (labels.done) parts.push(`"done" → "${labels.done}"`);
  if (!parts.length) return "";
  return ` Configured shorthand labels: ${parts.join(", ")}.`;
}

// ── Project references ──────────────────────────────────────

/**
 * A project ID, or a name matched without case. Active projects win over
 * archived ones with the same name. An error lists the active projects.
 */
export function findProject(ref: string | number, all: ProjectSummary[], active: ProjectSummary[]): ProjectSummary {
  const text = String(ref).trim();
  if (/^\d+$/.test(text)) {
    const byId = all.find((p) => p.id === Number(text));
    if (byId) return byId;
  }
  const norm = text.toLowerCase();
  const named = (list: ProjectSummary[]) => list.filter((p) => p.name.trim().toLowerCase() === norm);
  const matches = named(active).length ? named(active) : named(all);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`"${text}" names ${matches.length} projects: ${matches.map(formatProjectRef).join(", ")}. Pass the ID.`);
  }
  const archived = all.length - active.length;
  throw new Error(
    `No BugHerd project with the ID or name "${text}". Active projects:\n` +
      active.map((p) => `  ${formatProjectRef(p)}`).join("\n") +
      (archived > 0 ? `\n${archived} archived projects aren't listed; list_projects with archived shows them, and their ID or name works too.` : ""),
  );
}

export const formatProjectRef = (p: ProjectSummary) => `${p.name} (id: ${p.id})`;

// ── Task references ─────────────────────────────────────────

/** A global task ID, or "#67" for the board's local number, which costs one lookup. */
export async function resolveTaskId(
  client: Pick<BugherdClient, "getTaskByLocalId">,
  ref: number | string,
): Promise<number> {
  if (typeof ref === "number") return ref;
  const m = /^\s*(#)?(\d+)\s*$/.exec(ref);
  if (!m) throw new Error(`"${ref}" isn't a task ID. Pass the global ID (30000001) or "#67" for the board number.`);
  const n = Number(m[2]);
  return m[1] ? (await client.getTaskByLocalId(n)).id : n;
}

// ── Comment counts ──────────────────────────────────────────

/**
 * BugHerd's task endpoints don't include a comment count, so fetch each task's
 * comments. A failed fetch maps to null instead of failing the whole list.
 */
export async function countComments(
  client: BugherdClient,
  tasks: Task[],
): Promise<Map<number, number | null>> {
  const results = await Promise.allSettled(tasks.map(t => client.listComments(t.id)));
  return new Map(tasks.map((t, i) => {
    const r = results[i]!;
    return [t.id, r.status === "fulfilled" ? r.value.length : null];
  }));
}

// ── Formatting ──────────────────────────────────────────────

export function formatTask(t: Task, commentCount?: number | null): string {
  const lines = [
    `#${t.local_task_id} (id: ${t.id})`,
    `  Status: ${t.status}`,
    `  Priority: ${t.priority}`,
  ];
  if (commentCount !== undefined) {
    lines.push(`  Comments: ${commentCount ?? "unknown (fetch failed)"}`);
  }
  if (t.description) lines.push(`  Description: ${t.description}`);
  if (t.assigned_to) lines.push(`  Assigned to: ${t.assigned_to.display_name} (${t.assigned_to.email})`);
  if (t.assignees?.length) {
    lines.push(`  Assignees: ${t.assignees.map(a => a.display_name).join(", ")}`);
  }
  if (t.tag_names?.length) lines.push(`  Tags: ${t.tag_names.join(", ")}`);
  if (t.external_id) lines.push(`  External ID: ${t.external_id}`);
  if (t.site) lines.push(`  Site: ${t.site}`);
  if (t.url) lines.push(`  URL: ${t.url}`);
  if (t.screenshot_url) lines.push(`  Screenshot: ${t.screenshot_url}`);
  if (t.attachments?.length) {
    lines.push(`  Attachments:`, ...t.attachments.map(a => `    ${formatAttachment(a)}`));
  }
  if (t.requester) lines.push(`  Requester: ${t.requester.display_name} (${t.requester.email})`);
  if (t.requester_browser) lines.push(`  Browser: ${t.requester_browser}`);
  if (t.requester_os) lines.push(`  OS: ${t.requester_os}`);
  if (t.requester_resolution) lines.push(`  Resolution: ${t.requester_resolution}`);
  if (t.due_at) lines.push(`  Due: ${t.due_at}`);
  if (t.secret_link) lines.push(`  Public link: ${t.secret_link}`);
  lines.push(`  Created: ${t.created_at}`);
  lines.push(`  Updated: ${t.updated_at}`);
  return lines.join("\n");
}

export function formatWhoami(
  org: Organization,
  project: Pick<Project, "id" | "name"> | undefined,
  author: { userId?: number; userEmail?: string },
  profile: string,
): string {
  const commentAuthor =
    author.userId !== undefined
      ? `user ${author.userId}`
      : author.userEmail ?? "anonymous (set BUGHERD_USER_ID or BUGHERD_USER_EMAIL to post as a person)";
  const lines = [
    `Organization: ${org.name} (id: ${org.id})`,
    project
      ? `Project: ${project.name} (id: ${project.id})`
      : "Project: none pinned. Every project tool requires `project` (an ID or the exact name); list_projects shows them.",
    `Comments post as: ${commentAuthor}`,
  ];
  if (profile !== DEFAULT_PROFILE) lines.push(`Profile: ${profile}`);
  return lines.join("\n");
}

export function formatComment(c: Comment): string {
  // The create response leaves user_id out entirely; list responses may send null.
  const author = c.user_id == null ? "unknown user" : `user ${c.user_id}`;
  return `[${c.created_at}] (${author}${c.is_private ? ", private" : ""}): ${c.text}`;
}

export function formatColumn(c: Column): string {
  return `${c.name} (id: ${c.id}, tasks: ${c.tasks_count})`;
}

export function formatAttachment(a: TaskAttachment): string {
  return `${a.file_name} (id: ${a.id}) — ${a.url}`;
}

export function formatBytes(n: number): string {
  return n < 1024 * 1024
    ? `${(n / 1024).toFixed(1)} KB`
    : `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function saveFile(bytes: Buffer, fileName: string, saveTo?: string): string {
  const target = saveTo
    ? path.resolve(saveTo.replace(/^~(?=$|\/)/, os.homedir()))
    : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bugherd-")), path.basename(fileName));
  if (fs.existsSync(target)) {
    throw new Error(`Refusing to overwrite existing file: ${target}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}
