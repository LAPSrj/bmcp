import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { coerce, parseArgv, runCli, type ToolEntry } from "./cli.js";

const taskRef = z.union([z.number().int().positive(), z.string().regex(/^#?\d+$/)]);

describe("parseArgv", () => {
  test("splits flags from bare arguments", () => {
    expect(parseArgv(["#42", "Fixed it", "--is_private", "--no-screenshot", "--status=closed", "--page", "2"])).toEqual({
      flags: { is_private: true, screenshot: false, status: ["closed"], page: ["2"] },
      positional: ["#42", "Fixed it"],
    });
  });
});

describe("coerce", () => {
  test('"#42" stays a string and a bare number becomes the global ID', () => {
    expect(coerce(taskRef, ["#42"])).toBe("#42");
    expect(coerce(taskRef, ["30000001"])).toBe("30000001");
  });
  test("numbers, booleans, null and comma lists follow the schema", () => {
    expect(coerce(z.number().optional(), ["2"])).toBe(2);
    expect(coerce(z.boolean().optional(), ["false"])).toBe(false);
    expect(coerce(z.number().nullable().optional(), ["null"])).toBeNull();
    expect(coerce(z.array(z.string()).optional(), ["mobile,auth"])).toEqual(["mobile", "auth"]);
    expect(coerce(z.string(), ["a, b"])).toBe("a, b");
  });
});

describe("runCli", () => {
  const seen: unknown[] = [];
  const handler = (args: unknown) => {
    seen.push(args);
    return { content: [{ type: "text" as const, text: "ok" }] };
  };
  const tools = new Map<string, ToolEntry>([
    [
      "add_comment",
      {
        name: "add_comment",
        description: "Add a comment.",
        shape: { task_id: taskRef, text: z.string(), is_private: z.boolean().optional() },
        positional: ["task_id", "text"],
        handler,
      },
    ],
    [
      "get_attachment",
      {
        name: "get_attachment",
        description: "Download.",
        shape: { task_id: taskRef, save_to: z.string().optional(), screenshot: z.boolean().optional() },
        positional: ["task_id"],
        handler,
      },
    ],
    ["whoami", { name: "whoami", description: "Who.", shape: {}, handler }],
  ]);

  test("bare arguments fill the positional parameters in order, each one whole", async () => {
    expect(await runCli(["add_comment", "#42", "Fixed it, can you check?", "--is_private"], tools)).toBe(0);
    expect(seen.at(-1)).toEqual({ task_id: "#42", text: "Fixed it, can you check?", is_private: true });
  });

  test("--name value works for positional parameters too", async () => {
    expect(await runCli(["add_comment", "--task_id", "30000001", "--text", "Done"], tools)).toBe(0);
    expect(seen.at(-1)).toEqual({ task_id: "30000001", text: "Done" });
  });

  test("kebab-case flags name the snake_case parameters", async () => {
    expect(await runCli(["get_attachment", "#40", "--screenshot", "--save-to=/tmp/x.jpg"], tools)).toBe(0);
    expect(seen.at(-1)).toEqual({ task_id: "#40", screenshot: true, save_to: "/tmp/x.jpg" });
  });

  test("rejects an extra argument, a parameter given twice, unknown flags and unknown tools", async () => {
    expect(await runCli(["add_comment", "#42", "Fixed", "it"], tools)).toBe(1);
    expect(await runCli(["add_comment", "#42", "x", "--task_id", "1"], tools)).toBe(1);
    expect(await runCli(["whoami", "x"], tools)).toBe(1);
    expect(await runCli(["whoami", "--nope", "1"], tools)).toBe(1);
    expect(await runCli(["nope"], tools)).toBe(1);
  });

  test("a task reference that isn't a number or #number fails validation", async () => {
    expect(await runCli(["add_comment", "abc", "x"], tools)).toBe(1);
  });

  test("tools and help exit 0", async () => {
    expect(await runCli(["tools"], tools)).toBe(0);
    expect(await runCli(["help", "add_comment"], tools)).toBe(0);
    expect(await runCli(["help", "nope"], tools)).toBe(1);
  });
});
