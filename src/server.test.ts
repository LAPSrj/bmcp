import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

// Profiles in these tests have an empty api-key file: it makes the profile
// exist, and every call stops at the setup message without reaching BugHerd.
const ENTRY = path.join(import.meta.dir, "index.ts");
let root: string;
let dir: string;
let client: Client | undefined;

const put = (name: string, value = "") => fs.writeFileSync(path.join(dir, name), value);
const baseEnv = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? "",
  HOME: root,
  BUGHERD_CONFIG_DIR: dir,
  ...extra,
});

async function connect(extra: Record<string, string> = {}) {
  const changes: number[] = [];
  client = new Client({ name: "test", version: "1.0.0" });
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    changes.push(Date.now());
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: baseEnv(extra) }));
  return { client, changes };
}

async function accountEnum(c: Client, tool = "whoami"): Promise<string[] | undefined> {
  const { tools } = await c.listTools();
  const schema = tools.find((t) => t.name === tool)!.inputSchema as any;
  return schema.properties?.account?.enum;
}

async function until(check: () => boolean | Promise<boolean>, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error("timed out");
}

const text = (r: any) => (r.content as { text: string }[]).map((c) => c.text).join("\n");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bugherd-server-"));
  dir = path.join(root, "cfg");
  fs.mkdirSync(dir);
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("MCP server without credentials", () => {
  test("starts, lists every tool, and answers each call with the setup steps", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("whoami");
    expect(tools).toHaveLength(17);
    for (const [name, args] of [["whoami", {}], ["list_tasks", { project: "Northwind site" }], ["list_members", {}]] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(text(r)).toStartWith("BugHerd isn't set up: no API key found.");
      expect(text(r)).toContain(`install -m 600 /dev/stdin ${path.join(dir, "api-key")}`);
    }
  });
});

describe("MCP server projects", () => {
  const PROJECT_TOOLS = [
    "add_attachment", "add_comment", "delete_attachment", "get_attachment", "get_project", "get_task", "list_attachments",
    "list_columns", "list_comments", "list_tasks", "move_task", "update_task", "create_task",
  ].sort();

  test("without BUGHERD_PROJECT_ID, every project tool requires project and the others don't take it", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const withProject = tools.filter((t) => (t.inputSchema as any).properties?.project);
    expect(withProject.map((t) => t.name).sort()).toEqual(PROJECT_TOOLS);
    for (const t of withProject) {
      expect((t.inputSchema as any).required).toContain("project");
      expect((t.inputSchema as any).properties.project.default).toBeUndefined();
    }
    const missing = await client.callTool({ name: "list_tasks", arguments: {} });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("project");
  });

  test("BUGHERD_PROJECT_ID or its _FILE in env: no tool takes project", async () => {
    const envs: Record<string, string>[] = [{ BUGHERD_PROJECT_ID: "12345" }, { BUGHERD_PROJECT_ID_FILE: path.join(root, "pid") }];
    for (const extra of envs) {
      const { client } = await connect(extra);
      const { tools } = await client.listTools();
      expect(tools.filter((t) => (t.inputSchema as any).properties?.project)).toHaveLength(0);
      await client.close();
    }
  });
});

describe("MCP server accounts", () => {
  test("one profile: no account parameter", async () => {
    put("api-key");
    const { client } = await connect();
    expect(await accountEnum(client)).toBeUndefined();
  });

  test("several profiles: a required account enum, and results name the account", async () => {
    put("api-key");
    put("api-key-work");
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect((t.inputSchema as any).properties.account.enum).toEqual(["default", "work"]);
      expect((t.inputSchema as any).required).toContain("account");
    }
    const missing = await client.callTool({ name: "whoami", arguments: {} });
    expect(missing.isError).toBe(true);
    const r = await client.callTool({ name: "whoami", arguments: { account: "work" } });
    expect(r.isError).toBe(true);
    expect((r.content as any)[0].text).toBe("Account: work");
    expect(text(r)).toContain(path.join(dir, "api-key-work"));
  });

  test("adding and removing a profile sends list_changed and updates the enum", async () => {
    put("api-key");
    const { client, changes } = await connect();
    put("api-key-work");
    await until(() => changes.length > 0);
    expect(await accountEnum(client)).toEqual(["default", "work"]);
    put("api-key-acme");
    await until(async () => (await accountEnum(client))?.length === 3);
    expect(await accountEnum(client, "list_tasks")).toEqual(["default", "acme", "work"]);
    fs.rmSync(path.join(dir, "api-key-work"));
    fs.rmSync(path.join(dir, "api-key-acme"));
    await until(async () => (await accountEnum(client)) === undefined);
  });

  test("a config folder created after startup is watched", async () => {
    fs.rmdirSync(dir);
    const { client, changes } = await connect();
    fs.mkdirSync(dir);
    put("api-key");
    put("api-key-work");
    await until(() => changes.length > 0);
    await until(async () => (await accountEnum(client))?.length === 2);
  });

  test("the config folder deleted and created again is still watched", async () => {
    put("api-key");
    const { client } = await connect();
    fs.rmSync(dir, { recursive: true });
    await Bun.sleep(400);
    fs.mkdirSync(dir);
    await Bun.sleep(300);
    put("api-key");
    put("api-key-work");
    await until(async () => (await accountEnum(client))?.length === 2);
  });

  test("BUGHERD_PROFILE pins the account even with several profiles", async () => {
    put("api-key");
    put("api-key-work");
    const { client } = await connect({ BUGHERD_PROFILE: "work" });
    expect(await accountEnum(client)).toBeUndefined();
    const r = await client.callTool({ name: "whoami", arguments: {} });
    expect(text(r)).toContain('for the profile "work"');
    expect(text(r)).not.toContain("Account:");
  });

  test("BUGHERD_PROJECT_ID in the env block pins the default profile, as the existing .mcp.json files set it", async () => {
    put("api-key");
    put("api-key-work");
    const { client } = await connect({ BUGHERD_PROJECT_ID: "12345" });
    expect(await accountEnum(client)).toBeUndefined();
  });

  test("task_id takes a global ID or a #number on every task tool", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const withTask = tools.filter((t) => (t.inputSchema as any).properties?.task_id);
    expect(withTask.map((t) => t.name).sort()).toEqual(
      ["add_attachment", "add_comment", "delete_attachment", "get_attachment", "get_task", "list_attachments", "list_comments", "move_task", "update_task"],
    );
    for (const t of withTask) {
      const types = ((t.inputSchema as any).properties.task_id.anyOf ?? []).map((o: any) => o.type);
      expect(types).toEqual(["integer", "string"]);
    }
  });

  test("the server exits when stdin closes, with the watcher running", async () => {
    put("api-key");
    put("api-key-work");
    const proc = Bun.spawn([process.execPath, ENTRY], { env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    await Bun.sleep(300);
    proc.stdin.end();
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(3000).then(() => false)]);
    if (!exited) proc.kill();
    expect(exited).toBe(true);
  });
});

describe("CLI mode", () => {
  const cli = (args: string[], extra: Record<string, string> = {}) => {
    const r = Bun.spawnSync([process.execPath, ENTRY, ...args], { env: baseEnv(extra) });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  };

  test("tools lists every MCP tool, and help works without credentials", () => {
    const tools = cli(["tools"]);
    expect(tools.code).toBe(0);
    expect(tools.out.trim().split("\n")).toHaveLength(17);
    const help = cli(["help", "add_comment"]);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith("bugherd-mcp add_comment <task_id> <text> [--param value]");
    expect(help.out).toContain("--is_private <boolean>");
    expect(help.out).toMatch(/--project <number\|string>\s+required/);
    expect(cli(["help", "add_comment"], { BUGHERD_PROJECT_ID: "12345" }).out).not.toContain("--project");
  });

  test("without BUGHERD_PROJECT_ID, a project call without --project exits 1 before any request", () => {
    const r = cli(["list_comments", "#42"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("--project");
  });

  test("a call without credentials exits 1 with the setup steps", () => {
    const r = cli(["add_comment", "#42", "Fixed it.", "--is_private", "--project", "Northwind site"]);
    expect(r.code).toBe(1);
    expect(r.out).toStartWith("BugHerd isn't set up: no API key found.");
  });

  test("with several profiles, --account is required and listed in help", () => {
    put("api-key");
    put("api-key-work");
    const missing = cli(["whoami"]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("--account");
    expect(cli(["help", "whoami"]).out).toContain("--account <default|work>");
    const r = cli(["list_comments", "#42", "--account", "work", "--project", "12345"]);
    expect(r.code).toBe(1);
    expect(r.out).toStartWith("Account: work\n");
    expect(r.out).toContain("api-key-work");
  });

  test("BUGHERD_PROFILE picks the account without --account", () => {
    put("api-key");
    put("api-key-work");
    const r = cli(["whoami"], { BUGHERD_PROFILE: "work" });
    expect(r.code).toBe(1);
    expect(r.out).toContain('for the profile "work"');
  });
});
