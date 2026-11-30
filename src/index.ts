#!/usr/bin/env node

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as path from "node:path";
import * as fs from "node:fs";
import type { BugherdClient, ProjectSummary } from "./bugherd-client.js";
import { runCli, type ToolEntry, type ToolResult } from "./cli.js";
import { SetupError, accountMode, configDir, projectPinned, sameMode, type AccountMode } from "./profiles.js";
import {
  loadConfig,
  findProject,
  formatProjectRef,
  resolveTaskId,
  createClient,
  columnLabels,
  resolveStatus,
  labelHint,
  countComments,
  formatTask,
  formatComment,
  formatColumn,
  formatAttachment,
  formatBytes,
  formatWhoami,
  saveFile,
  type Config,
} from "./shared.js";

// ── Mode: MCP server on stdio (no args) vs one-shot CLI call ─
const CLI_ARGS = process.argv.slice(2).filter((a) => a !== "--stdio");
const CLI_MODE = CLI_ARGS.length > 0 && !process.argv.includes("--stdio");

// ── Accounts: one profile per API key file, see profiles.ts ─
let mode: AccountMode = accountMode(process.env);

// ── Project: pinned by the env block, or named on every call ─
const PROJECT_PINNED = projectPinned(process.env);

// Credentials are read on every call, so the server starts without them and
// picks up a key written later.
interface Session {
  client: BugherdClient;
  config: Config;
  profile: string;
  projects?: { at: number; all: ProjectSummary[]; active: ProjectSummary[] };
}
const sessions = new Map<string, { fingerprint: string; session: Session }>();

function getSession(profile: string): Session {
  const config = loadConfig(process.env, profile);
  const fingerprint = JSON.stringify(config);
  const hit = sessions.get(profile);
  if (hit && hit.fingerprint === fingerprint) return hit.session;
  const session = { client: createClient(config), config, profile };
  sessions.set(profile, { fingerprint, session });
  return session;
}

const PROJECT_LIST_TTL_MS = 10 * 60_000;

/** Resolves against a cached project list, fetched again once when the name or ID isn't in it. */
async function lookupProject(session: Session, ref: string | number): Promise<ProjectSummary> {
  const load = async () => {
    const [all, active] = await Promise.all([session.client.listProjects(), session.client.listActiveProjects()]);
    return (session.projects = { at: Date.now(), all, active });
  };
  const cached = session.projects && Date.now() - session.projects.at < PROJECT_LIST_TTL_MS ? session.projects : undefined;
  const list = cached ?? (await load());
  try {
    return findProject(ref, list.all, list.active);
  } catch (e) {
    if (!cached) throw e;
    const fresh = await load();
    return findProject(ref, fresh.all, fresh.active);
  }
}

const projectParam = z
  .union([z.number().int().positive(), z.string().min(1)])
  .describe("The BugHerd project: its ID or exact name (list_projects shows them). Required on every call; there's no default.");

// Tool descriptions name the configured column shorthands, which come from env only.
const labels = { columnLabels: columnLabels(process.env) };

// ── Result helpers ──────────────────────────────────────────
const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

async function run(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SetupError) return fail(e.message);
    return fail(e instanceof Error ? e.message : String(e));
  }
}

// ── Tool registry ───────────────────────────────────────────
// Every tool registers once and lands in the MCP server and in TOOLS, which
// the CLI dispatches from, so the two modes can't drift apart.
const server = new McpServer(
  { name: "bugherd", version: "1.0.0" },
  {
    instructions:
      "When the tools have a `project` parameter, this server isn't tied to one BugHerd project: pass the project the request is about (its ID or exact name; list_projects shows them), and ask the user when it isn't clear. Never guess one. " +
      "When the tools have an `account` parameter, the user has several BugHerd accounts: pick the one the request is about, or ask the user which one.",
  },
);
const TOOLS = new Map<string, ToolEntry>();
const DEFS: { base: z.ZodRawShape; needsProject: boolean; entry: ToolEntry; registered: RegisteredTool }[] = [];

function shapeFor(base: z.ZodRawShape, needsProject: boolean): z.ZodRawShape {
  const withProject = needsProject && !PROJECT_PINNED ? { project: projectParam, ...base } : base;
  if (mode.kind === "single") return withProject;
  const account = z
    .enum(mode.profiles)
    .describe(`Which BugHerd account to use: ${mode.profiles.join(", ")}. Pick the one the request is about, or ask the user.`);
  return { account, ...withProject };
}

function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, client: BugherdClient, session: Session) => Promise<ToolResult>,
  opts: { positional?: (keyof S & string)[]; project?: boolean } = {},
): void {
  const needsProject = !!opts.project;
  const call = async ({ account, project, ...args }: any = {}): Promise<ToolResult> => {
    const m = mode;
    const invoke = async (profile: string) => {
      let header: string | undefined;
      const result = await run(async () => {
        const session = getSession(profile);
        if (!needsProject || PROJECT_PINNED) return handler(args, session.client, session);
        const p = await lookupProject(session, project);
        header = `Project: ${formatProjectRef(p)}`;
        return handler(args, session.client.forProject(String(p.id)), session);
      });
      return header ? { ...result, content: [{ type: "text" as const, text: header }, ...result.content] } : result;
    };
    if (m.kind === "single") return invoke(m.profile);
    if (!account) return fail(`Pass account, one of: ${m.profiles.join(", ")}.`);
    const result = await invoke(account);
    return { ...result, content: [{ type: "text", text: `Account: ${account}` }, ...result.content] };
  };
  const entry: ToolEntry = { name, description, shape: shapeFor(shape, needsProject), handler: call, positional: opts.positional };
  TOOLS.set(name, entry);
  DEFS.push({ base: shape, needsProject, entry, registered: server.tool(name, description, entry.shape, call as any) });
}

// Each update() sends tools/list_changed, so the client fetches the new schemas.
function refreshAccounts(): void {
  const next = accountMode(process.env);
  if (sameMode(next, mode)) return;
  mode = next;
  for (const d of DEFS) {
    d.entry.shape = shapeFor(d.base, d.needsProject);
    d.registered.update({ paramsSchema: d.entry.shape });
  }
}

function watchAccounts(): void {
  if (mode.kind === "single" && mode.pinned) return;
  const dir = configDir(process.env);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(refreshAccounts, 200);
  };
  const watch = (target: string, onEvent: (file: string | null) => void) => {
    try {
      const w = fs.watch(target, (_event, file) => onEvent(file));
      w.on("error", () => w.close());
      w.unref();
      return w;
    } catch {
      return undefined;
    }
  };
  let dirWatcher = watch(dir, changed);
  let poll: ReturnType<typeof setInterval> | undefined;
  // The parent's events re-attach the watch when the folder is created, or deleted and created again.
  watch(path.dirname(dir), (file) => {
    if (file !== path.basename(dir)) return;
    dirWatcher?.close();
    dirWatcher = watch(dir, changed);
    // Bun 1.3.6 never reports events from a new watch on a path it watched before the folder was deleted, so also check every 2s.
    if (!poll) {
      poll = setInterval(refreshAccounts, 2000);
      poll.unref();
    }
    changed();
  });
}

const taskRef = z
  .union([z.number().int().positive(), z.string().regex(/^#?\d+$/, 'Use the global ID (30000001) or "#67"')])
  .describe('Global task ID (30000001), or "#67" for the board\'s local task number');

// ── Tool: whoami ────────────────────────────────────────────

tool(
  "whoami",
  "Show the BugHerd organization and project the configured API key reaches, and who comments post as. Use it to check the setup works.",
  {},
  async (_args, client, { config, profile }) => {
    const [org, project] = await Promise.all([
      client.getOrganization(),
      config.projectId ? client.getProject() : undefined,
    ]);
    return ok(formatWhoami(org, project, config, profile));
  },
);

// ── Tool: list_projects ─────────────────────────────────────

tool(
  "list_projects",
  "List the organization's BugHerd projects with their IDs. Use a name or ID from here as the `project` parameter.",
  {
    archived: z.boolean().optional().describe("Include archived projects (default: active ones only)"),
  },
  async ({ archived }, client) => {
    const projects = archived ? await client.listProjects() : await client.listActiveProjects();
    const header = `${projects.length} ${archived ? "projects, archived ones included" : "active projects"}:`;
    return ok([header, ...projects.map((p) => `  ${formatProjectRef(p)}`)].join("\n"));
  },
);

// ── Tool: get_project ───────────────────────────────────────

tool(
  "get_project",
  "Get project details including members, guests, and columns",
  {},
  async (_args, client) => {
    const project = await client.getProject();
    const columnLabels = client.columnLabels;
    const labelInfo = [];
    if (columnLabels.pending) labelInfo.push(`Pending → "${columnLabels.pending}"`);
    if (columnLabels.inProgress) labelInfo.push(`In Progress → "${columnLabels.inProgress}"`);
    if (columnLabels.done) labelInfo.push(`Done → "${columnLabels.done}"`);

    const lines = [
      `Project: ${project.name} (id: ${project.id})`,
      `URL: ${project.devurl}`,
      `Active: ${project.is_active}`,
      "",
      "Columns:",
      ...project.columns.map(c => `  ${formatColumn(c)}`),
    ];

    if (labelInfo.length) {
      lines.push("", "Configured column labels:", ...labelInfo.map(l => `  ${l}`));
    }

    if (project.members.length) {
      lines.push("", "Members:", ...project.members.map(m => `  ${m.display_name} (${m.email}, id: ${m.id})`));
    }
    if (project.guests.length) {
      lines.push("", "Guests:", ...project.guests.map(g => `  ${g.display_name} (${g.email}, id: ${g.id})`));
    }

    return ok(lines.join("\n"));
  },
  { project: true },
);

// ── Tool: list_columns ──────────────────────────────────────

tool(
  "list_columns",
  "List all columns (statuses) in the project",
  {},
  async (_args, client) => {
    const columns = await client.listColumns();
    const text = columns.map(c => formatColumn(c)).join("\n");
    return ok(text || "No columns found.");
  },
  { project: true },
);

// ── Tool: list_tasks ────────────────────────────────────────

tool(
  "list_tasks",
  `List tasks in the project with optional filters. Returns up to 100 tasks per page. Each task shows its comment count (including private comments); use list_comments to read them. The status filter forwards to BH's lifecycle filter, not a true column filter — see the status param description for the conflation; use list_columns / get_project to see the actual columns.${labelHint(labels)}`,
  {
    status: z.string().optional().describe(`Filter by BugHerd LIFECYCLE state (forwarded as ?status= to the API). Common values: "closed" (closed tasks, detached from columns), plus column-name strings that BH happens to use as lifecycle labels for OPEN tasks (e.g. "Ready for Review", "In Progress", "Client Review"). Does NOT reliably filter by column — notably "Completed" returns 0 (those tasks have lifecycle "closed"), and any non-default column whose name BH doesn't echo as a lifecycle label will also return 0. Use list_columns + get_project to see which columns actually map to a matching lifecycle. Shorthand: "pending", "in_progress", "done" (resolved to the BUGHERD_COLUMN_* env values).${labelHint(labels)}`),
    priority: z.string().optional().describe("Filter by priority: not set, critical, important, normal, minor"),
    tag: z.string().optional().describe("Filter by tag name"),
    assigned_to_id: z.number().optional().describe("Filter by assignee user ID"),
    external_id: z.string().optional().describe("Filter by external ID (e.g. JIRA ticket)"),
    updated_since: z.string().optional().describe("ISO datetime — only return tasks updated after this time"),
    created_since: z.string().optional().describe("ISO datetime — only return tasks created after this time"),
    page: z.number().optional().describe("Page number (default 1, max 100 results per page)"),
  },
  async (params, client) => {
    const resolved = { ...params };
    if (resolved.status) {
      resolved.status = resolveStatus(client, resolved.status);
    }
    const { tasks, count } = await client.listTasks(resolved);
    if (!tasks.length) {
      return ok(`No tasks found matching status "${resolved.status ?? "any"}" (total: ${count}).`);
    }
    const commentCounts = await countComments(client, tasks);
    const header = `Showing ${tasks.length} of ${count} tasks (page ${params.page ?? 1}):`;
    return ok([header, "", ...tasks.map(t => formatTask(t, commentCounts.get(t.id)))].join("\n"));
  },
  { project: true },
);

// ── Tool: get_task ──────────────────────────────────────────

tool(
  "get_task",
  "Get full details of a single task by its global ID or local #number",
  {
    task_id: taskRef.optional(),
    local_task_id: z.number().optional().describe("Project-scoped local task number (the # number)"),
  },
  async (params, client) => {
    if (!params.task_id && !params.local_task_id) {
      return fail("Provide either task_id or local_task_id.");
    }
    const ref = params.local_task_id ? `#${params.local_task_id}` : params.task_id!;
    const local = typeof ref === "string" && ref.startsWith("#") ? Number(ref.slice(1)) : undefined;
    const task = local
      ? await client.getTaskByLocalId(local)
      : await client.getTask(await resolveTaskId(client, ref));
    return ok(formatTask(task));
  },
  { project: true, positional: ["task_id"] },
);

// ── Tool: create_task ───────────────────────────────────────

tool(
  "create_task",
  "Create a new task/bug in the project",
  {
    description: z.string().describe("Task description (required)"),
    priority: z.enum(["not set", "critical", "important", "normal", "minor"]).optional().describe("Task priority"),
    status: z.string().optional().describe(`Column/status name or shorthand ("pending", "in_progress", "done"). Omit for feedback/triage.${labelHint(labels)}`),
    assigned_to_email: z.string().optional().describe("Email of the team member to assign"),
    assigned_to_id: z.number().optional().describe("User ID to assign"),
    requester_email: z.string().optional().describe("Email of the person reporting the bug"),
    tag_names: z.array(z.string()).optional().describe("Tags to apply"),
    external_id: z.string().optional().describe("External reference ID (e.g. JIRA-123)"),
  },
  async (params, client) => {
    const resolved = { ...params };
    if (resolved.status) resolved.status = resolveStatus(client, resolved.status);
    const task = await client.createTask(resolved);
    return ok(`Task created:\n${formatTask(task)}`);
  },
  { project: true, positional: ["description"] },
);

// ── Tool: update_task ───────────────────────────────────────

tool(
  "update_task",
  "Update an existing task (description, priority, tags, external ID, assignee, etc.)",
  {
    task_id: taskRef,
    description: z.string().optional().describe("New description"),
    priority: z.enum(["not set", "critical", "important", "normal", "minor"]).optional().describe("New priority"),
    assigned_to_id: z.number().nullable().optional().describe("User ID to assign (null to unassign all)"),
    assigned_to_email: z.string().optional().describe("Email to assign"),
    unassign_user: z.number().optional().describe("Remove specific assignee by user ID"),
    tag_names: z.array(z.string()).optional().describe("Replace all tags with this list"),
    external_id: z.string().optional().describe("Set external reference ID"),
    site: z.string().optional().describe("Override the site URL"),
    url: z.string().optional().describe("Override the page path"),
  },
  async ({ task_id, ...updates }, client) => {
    const task = await client.updateTask(await resolveTaskId(client, task_id), updates);
    return ok(`Task updated:\n${formatTask(task)}`);
  },
  { project: true, positional: ["task_id"] },
);

// ── Tool: move_task ─────────────────────────────────────────

tool(
  "move_task",
  `Move a task to a different column/status. Accepts any column name or shorthand labels.${labelHint(labels)}`,
  {
    task_id: taskRef,
    column: z.string().describe(`Target column name or shorthand ("pending", "in_progress", "done").${labelHint(labels)}`),
  },
  async ({ task_id, column }, client) => {
    const targetStatus = resolveStatus(client, column);
    const task = await client.updateTask(await resolveTaskId(client, task_id), { status: targetStatus });
    return ok(`Task #${task.local_task_id} moved to "${task.status}":\n${formatTask(task)}`);
  },
  { project: true, positional: ["task_id", "column"] },
);

// ── Tool: add_comment ───────────────────────────────────────

tool(
  "add_comment",
  "Add a comment to a task",
  {
    task_id: taskRef,
    text: z.string().describe("Comment text"),
    user_id: z.number().int().optional().describe("Post as this BugHerd user ID (overrides the configured default author)"),
    email: z.string().optional().describe("Post as this user, looked up by email (overrides the configured default author)"),
    is_private: z.boolean().optional().describe("If true, only visible to team members (not guests/clients)"),
  },
  async ({ task_id, text, user_id, email, is_private }, client) => {
    const comment = await client.addComment(await resolveTaskId(client, task_id), text, { user_id, email, is_private });
    return ok(`Comment added:\n${formatComment(comment)}`);
  },
  { project: true, positional: ["task_id", "text"] },
);

// ── Tool: list_comments ─────────────────────────────────────

tool(
  "list_comments",
  "List all comments on a task, including private ones",
  {
    task_id: taskRef,
  },
  async ({ task_id }, client) => {
    const comments = await client.listComments(await resolveTaskId(client, task_id));
    if (!comments.length) return ok("No comments on this task.");
    return ok(comments.map(c => formatComment(c)).join("\n"));
  },
  { project: true, positional: ["task_id"] },
);

// ── Tool: list_attachments ──────────────────────────────────

tool(
  "list_attachments",
  "List all attachments on a task",
  {
    task_id: taskRef,
  },
  async ({ task_id }, client) => {
    const attachments = await client.listAttachments(await resolveTaskId(client, task_id));
    if (!attachments.length) return ok("No attachments on this task.");
    return ok(attachments.map(a => formatAttachment(a)).join("\n"));
  },
  { project: true, positional: ["task_id"] },
);

// ── Tool: get_attachment ────────────────────────────────────

tool(
  "get_attachment",
  "Download a task attachment, or the task's annotated screenshot, to a file. Always writes to disk and returns the path — file contents are never returned inline, whatever the size or type. Read the returned path to view the file. Select the attachment by attachment_id or file_name (use list_attachments to see them), or pass screenshot:true for the BugHerd capture, which is not in the attachments list.",
  {
    task_id: taskRef,
    attachment_id: z.number().optional().describe("Attachment ID to download"),
    file_name: z.string().optional().describe("Attachment file name to download (case-insensitive), e.g. 'Stacked cards.png'"),
    screenshot: z.boolean().optional().describe("Download the task's annotated screenshot instead of an attachment"),
    save_to: z.string().optional().describe("Path to write the file to. Defaults to a temp directory. Will not overwrite an existing file."),
  },
  async ({ task_id: ref, attachment_id, file_name, screenshot, save_to }, client) => {
    if (!screenshot && attachment_id === undefined && !file_name) {
      return fail("Provide attachment_id, file_name, or screenshot:true.");
    }
    const task_id = await resolveTaskId(client, ref);

    const { name, contentType, bytes, source } = screenshot
      ? await client.downloadScreenshot(task_id).then(r => ({
          name: path.basename(new URL(r.url).pathname),
          contentType: r.contentType,
          bytes: r.bytes,
          source: `screenshot of task ${task_id}`,
        }))
      : await client.downloadAttachment(task_id, { attachmentId: attachment_id, fileName: file_name }).then(r => ({
          name: r.attachment.file_name,
          contentType: r.contentType,
          bytes: r.bytes,
          source: `${r.attachment.file_name} (id: ${r.attachment.id})`,
        }));

    const savedPath = saveFile(bytes, name, save_to);
    const summary = `${source} — ${contentType}, ${formatBytes(bytes.length)}`;
    return ok(`${summary}\nSaved to: ${savedPath}`);
  },
  { project: true, positional: ["task_id"] },
);

// ── Tool: add_attachment ────────────────────────────────────

tool(
  "add_attachment",
  "Add an attachment to a task, either from a public URL that BugHerd downloads or from a local file that this server uploads",
  {
    task_id: taskRef,
    file_name: z.string().describe("Name for the file (e.g. screenshot.png)"),
    url: z.string().describe("Public http(s) URL of the file, or an absolute local file path to upload"),
  },
  async ({ task_id, file_name, url }, client) => {
    // From the shell a relative path means the caller's folder; the server's own folder means nothing to an agent.
    const source = CLI_MODE && !/^https?:\/\//i.test(url) ? path.resolve(url) : url;
    const attachment = await client.addAttachment(await resolveTaskId(client, task_id), file_name, source);
    return ok(`Attachment added:\n${formatAttachment(attachment)}`);
  },
  { project: true, positional: ["task_id", "file_name", "url"] },
);

// ── Tool: delete_attachment ─────────────────────────────────

tool(
  "delete_attachment",
  "Delete an attachment from a task",
  {
    task_id: taskRef,
    attachment_id: z.number().describe("Attachment ID to delete"),
  },
  async ({ task_id, attachment_id }, client) => {
    await client.deleteAttachment(await resolveTaskId(client, task_id), attachment_id);
    return ok(`Attachment ${attachment_id} deleted.`);
  },
  { project: true, positional: ["task_id", "attachment_id"] },
);

// ── Tool: list_members ──────────────────────────────────────

tool(
  "list_members",
  "List all team members in the organization",
  {},
  async (_args, client) => {
    const members = await client.listMembers();
    if (!members.length) return ok("No members found.");
    return ok(members.map(m => `${m.display_name} (${m.email}, id: ${m.id})`).join("\n"));
  }
);

// ── Tool: list_guests ───────────────────────────────────────

tool(
  "list_guests",
  "List all guests/clients in the organization",
  {},
  async (_args, client) => {
    const guests = await client.listGuests();
    if (!guests.length) return ok("No guests found.");
    return ok(guests.map(g => `${g.display_name} (${g.email}, id: ${g.id})`).join("\n"));
  }
);

// ── Start ───────────────────────────────────────────────────

async function main() {
  if (CLI_MODE) process.exit(await runCli(CLI_ARGS, TOOLS));
  await server.connect(new StdioServerTransport());
  watchAccounts();
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
