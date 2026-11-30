import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Task } from "./bugherd-client.js";
import { SetupError } from "./profiles.js";
import {
  columnLabels,
  createClient,
  findProject,
  formatAttachment,
  formatBytes,
  formatColumn,
  formatComment,
  formatTask,
  formatWhoami,
  labelHint,
  loadConfig,
  resolveConfig,
  resolveStatus,
  resolveTaskId,
} from "./shared.js";

let dir: string;
const put = (name: string, value = "x") => fs.writeFileSync(path.join(dir, name), value);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugherd-shared-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("config lookup", () => {
  test("resolveConfig with BUGHERD_PROJECT_ID set and the key from the file, as the Looper check script does", () => {
    put("api-key", "key-d");
    put("project-id", "111");
    put("user-id", "67890");
    const config = resolveConfig({ BUGHERD_CONFIG_DIR: dir, BUGHERD_PROJECT_ID: "222", BUGHERD_MAX_RETRIES: "2" });
    expect(config).toEqual({
      apiKey: "key-d",
      projectId: "222",
      userId: 67890,
      userEmail: undefined,
      maxConcurrency: undefined,
      maxRetryDelayMs: undefined,
      maxRetries: 2,
    });
  });
  test("resolveConfig uses BUGHERD_PROFILE", () => {
    put("api-key-work", "key-w");
    expect(resolveConfig({ BUGHERD_CONFIG_DIR: dir, BUGHERD_PROFILE: "work", BUGHERD_PROJECT_ID: "1" }).apiKey).toBe("key-w");
  });
  test("loadConfig throws the setup message instead of exiting, and leaves the project unset without the env var", () => {
    expect(() => loadConfig({ BUGHERD_CONFIG_DIR: dir }, "default")).toThrow(SetupError);
    put("api-key");
    put("project-id", "111");
    expect(loadConfig({ BUGHERD_CONFIG_DIR: dir }, "default").projectId).toBeUndefined();
  });
  const exitOf = (env: Record<string, string>) => {
    const script = `import { resolveConfig } from ${JSON.stringify(path.join(import.meta.dir, "shared.ts"))}; resolveConfig();`;
    const r = Bun.spawnSync([process.execPath, "-e", script], {
      env: { PATH: process.env.PATH ?? "", HOME: dir, BUGHERD_CONFIG_DIR: dir, ...env },
    });
    return { code: r.exitCode, err: r.stderr.toString() };
  };
  test("resolveConfig exits 1 with the setup message when the key is missing", () => {
    const r = exitOf({ BUGHERD_PROJECT_ID: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("BugHerd isn't set up: no API key found.");
  });
  test("resolveConfig exits 1 when BUGHERD_PROJECT_ID isn't set, even with a project-id file", () => {
    put("api-key");
    put("project-id", "111");
    const r = exitOf({});
    expect(r.code).toBe(1);
    expect(r.err).toContain("No BugHerd project: set BUGHERD_PROJECT_ID");
  });
  test("createClient takes the column labels from env", () => {
    const client = createClient({ apiKey: "k", projectId: "1" }, { BUGHERD_COLUMN_DONE: "Shipped" });
    expect(client.columnLabels).toEqual({ pending: undefined, inProgress: undefined, done: "Shipped" });
    expect(client.projectId).toBe("1");
  });
});

describe("findProject", () => {
  const active = [
    { id: 12345, name: "Northwind site" },
    { id: 12346, name: "Acme :: Website" },
  ];
  const all = [...active, { id: 11111, name: "Old Microsite" }, { id: 11112, name: "Acme :: Website" }, { id: 11113, name: "Pilot" }, { id: 11114, name: "pilot" }];

  test("an ID, as a number or a string, matches any project, archived ones included", () => {
    expect(findProject(12345, all, active)).toEqual({ id: 12345, name: "Northwind site" });
    expect(findProject("11111", all, active)).toEqual({ id: 11111, name: "Old Microsite" });
  });
  test("a name matches without case, and an active project wins over an archived one with the same name", () => {
    expect(findProject("northwind SITE", all, active).id).toBe(12345);
    expect(findProject("Acme :: Website", all, active).id).toBe(12346);
    expect(findProject("old microsite", all, active).id).toBe(11111);
  });
  test("a name with two matches asks for the ID", () => {
    expect(() => findProject("Pilot", all, active)).toThrow('"Pilot" names 2 projects: Pilot (id: 11113), pilot (id: 11114). Pass the ID.');
  });
  test("no match lists the active projects and says how many archived ones aren't listed", () => {
    let message = "";
    try {
      findProject("Orion", all, active);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(
      'No BugHerd project with the ID or name "Orion". Active projects:\n' +
        "  Northwind site (id: 12345)\n  Acme :: Website (id: 12346)\n" +
        "4 archived projects aren't listed; list_projects with archived shows them, and their ID or name works too.",
    );
    expect(() => findProject(99999, all, active)).toThrow("No BugHerd project");
  });
});

describe("resolveTaskId", () => {
  const looked: number[] = [];
  const client = {
    getTaskByLocalId: async (n: number) => {
      looked.push(n);
      return { id: 30000000 + n } as Task;
    },
  };
  test("a number or a digit string is the global ID, with no lookup", async () => {
    expect(await resolveTaskId(client, 30000001)).toBe(30000001);
    expect(await resolveTaskId(client, "30000001")).toBe(30000001);
    expect(looked).toEqual([]);
  });
  test('"#67" looks up the local number', async () => {
    expect(await resolveTaskId(client, "#67")).toBe(30000067);
    expect(looked).toEqual([67]);
  });
  test("anything else is an error that shows both forms", async () => {
    expect(resolveTaskId(client, "abc")).rejects.toThrow('"#67"');
  });
});

describe("column shorthands", () => {
  const labels = { columnLabels: columnLabels({ BUGHERD_COLUMN_PENDING: "Backlog", BUGHERD_COLUMN_DONE: "Shipped" }) };
  test("resolveStatus maps shorthands and the label itself, case-insensitive", () => {
    expect(resolveStatus(labels, "pending")).toBe("Backlog");
    expect(resolveStatus(labels, "BACKLOG")).toBe("Backlog");
    expect(resolveStatus(labels, "done")).toBe("Shipped");
    expect(resolveStatus(labels, "in_progress")).toBe("in_progress");
    expect(resolveStatus(labels, "Client Review")).toBe("Client Review");
  });
  test("labelHint lists only the configured shorthands", () => {
    expect(labelHint(labels)).toBe(' Configured shorthand labels: "pending" → "Backlog", "done" → "Shipped".');
    expect(labelHint({ columnLabels: {} })).toBe("");
  });
});

describe("formatters", () => {
  const base: Task = {
    id: 30000001,
    local_task_id: 67,
    project_id: 12345,
    created_at: "2026-07-14T18:02:11Z",
    updated_at: "2026-07-20T17:30:02Z",
    closed_at: null,
    description: "Make the pricing card clickable",
    status: "Ready for Review",
    status_id: 1,
    priority: "normal",
    priority_id: 3,
    tag_names: [],
    external_id: null,
    screenshot_url: null,
  };

  test("formatTask prints only the fields the task has", () => {
    expect(formatTask(base)).toBe(
      [
        "#67 (id: 30000001)",
        "  Status: Ready for Review",
        "  Priority: normal",
        "  Description: Make the pricing card clickable",
        "  Created: 2026-07-14T18:02:11Z",
        "  Updated: 2026-07-20T17:30:02Z",
      ].join("\n"),
    );
  });
  test("formatTask with a comment count, people, tags and attachments", () => {
    const out = formatTask(
      {
        ...base,
        tag_names: ["pricing", "mobile"],
        assigned_to: { id: 1, email: "alex@example.com", display_name: "Alex Rivera" },
        assignees: [{ id: 1, email: "alex@example.com", display_name: "Alex Rivera" }],
        attachments: [{ id: 4000001, file_name: "card.png", url: "https://files.bugherd.com/t/card.png" }],
      },
      3,
    );
    expect(out).toContain("  Comments: 3");
    expect(out).toContain("  Assigned to: Alex Rivera (alex@example.com)");
    expect(out).toContain("  Assignees: Alex Rivera");
    expect(out).toContain("  Tags: pricing, mobile");
    expect(out).toContain("  Attachments:\n    card.png (id: 4000001) — https://files.bugherd.com/t/card.png");
  });
  test("formatTask shows a failed comment count", () => {
    expect(formatTask(base, null)).toContain("  Comments: unknown (fetch failed)");
  });
  test("formatComment names the author or says it's unknown", () => {
    const c = { id: 1, text: "Fixed", created_at: "2026-07-20T17:31:00Z", is_private: true };
    expect(formatComment({ ...c, user_id: 67890 })).toBe("[2026-07-20T17:31:00Z] (user 67890, private): Fixed");
    expect(formatComment({ ...c, user_id: null, is_private: false })).toBe("[2026-07-20T17:31:00Z] (unknown user): Fixed");
  });
  test("formatColumn, formatAttachment and formatBytes", () => {
    expect(formatColumn({ id: 5, name: "Done", project_id: 1, tasks_count: 4 })).toBe("Done (id: 5, tasks: 4)");
    expect(formatAttachment({ id: 9, file_name: "a.png", url: "https://files.bugherd.com/a.png" })).toBe(
      "a.png (id: 9) — https://files.bugherd.com/a.png",
    );
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
  test("formatWhoami shows the organization, project, comment author and a named profile", () => {
    const org = { id: 100, name: "Acme" };
    const project = { id: 12345, name: "Northwind site" };
    expect(formatWhoami(org, project, { userId: 67890, userEmail: "sam@example.com" }, "default")).toBe(
      "Organization: Acme (id: 100)\nProject: Northwind site (id: 12345)\nComments post as: user 67890",
    );
    const named = formatWhoami(org, project, { userEmail: "sam@example.com" }, "work");
    expect(named).toContain("Comments post as: sam@example.com");
    expect(named).toEndWith("Profile: work");
    expect(formatWhoami(org, project, {}, "default")).toContain("Comments post as: anonymous");
  });
  test("formatWhoami without a pinned project says every call must pass project", () => {
    expect(formatWhoami({ id: 100, name: "Acme" }, undefined, {}, "default")).toContain(
      "Project: none pinned. Every project tool requires `project`",
    );
  });
});
