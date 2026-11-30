/**
 * CLI mode: the same tools the MCP server exposes, callable from a shell.
 *
 *   bugherd-mcp list_tasks --status pending
 *   bugherd-mcp add_comment "#42" "Fixed on staging." --is_private
 *   bugherd-mcp tools               # every tool, one per line
 *   bugherd-mcp help add_comment    # that tool's parameters
 *
 * Tools are handed in from index.ts (the registry both modes read), so a tool
 * added for MCP is a CLI subcommand for free.
 */

import { z } from "zod";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

export interface ToolEntry {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  handler: (args: any) => ToolResult | Promise<ToolResult>;
  /** Parameters that bare (non --flag) CLI arguments fill, in order, one argument each. */
  positional?: string[];
}

/** `--key value`, `--key=value`, `--flag` (true), `--no-flag` (false). A key
 * repeated becomes an array, so `--x a --x b` fills an array param. Bare
 * arguments are returned separately. */
export function parseArgv(argv: string[]): {
  flags: Record<string, string[] | true | false>;
  positional: string[];
} {
  const flags: Record<string, string[] | true | false> = {};
  const positional: string[] = [];
  const push = (key: string, value: string) => {
    const prev = flags[key];
    if (Array.isArray(prev)) prev.push(value);
    else flags[key] = [value];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      push(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      if (body.startsWith("no-")) flags[body.slice(3)] = false;
      else flags[body] = true;
      continue;
    }
    push(body, next);
    i++;
  }
  return { flags, positional };
}

/**
 * argv is all strings; the tool schemas are not. Offer the schema the
 * plausible readings of the string and keep the first it accepts, so the
 * field's own schema decides. Strings come first, so "#42" stays a string.
 */
export function coerce(schema: z.ZodTypeAny, raw: string[] | true | false): unknown {
  const candidates: unknown[] = [];

  if (typeof raw === "boolean") {
    candidates.push(raw, String(raw));
  } else if (raw.length > 1) {
    candidates.push(raw);
    const nums = raw.map(Number);
    if (nums.every((n) => !Number.isNaN(n))) candidates.push(nums);
  } else {
    const one = raw[0]!;
    candidates.push(one);
    if (one.includes(",")) candidates.push(one.split(",").map((s) => s.trim()).filter(Boolean));
    candidates.push([one]);
    const n = Number(one);
    if (one.trim() !== "" && !Number.isNaN(n)) candidates.push(n, [n]);
    if (one === "true") candidates.push(true);
    if (one === "false") candidates.push(false);
    if (one === "null") candidates.push(null);
    if (/^\s*[[{]/.test(one)) {
      try {
        candidates.push(JSON.parse(one));
      } catch {
        // not JSON; the other readings still apply
      }
    }
  }

  for (const c of candidates) {
    const r = schema.safeParse(c);
    if (r.success) return r.data;
  }
  // Nothing fit: hand back the raw form so the top-level parse reports the
  // field's own error.
  return typeof raw === "boolean" ? raw : raw.length > 1 ? raw : raw[0];
}

/** Best-effort one-word type for --help, tolerant of zod version differences. */
function typeName(schema: z.ZodTypeAny): string {
  const def: any = (schema as any).def ?? (schema as any)._def;
  const kind: string | undefined = def?.type ?? def?.typeName;
  switch (kind) {
    case "optional":
    case "default":
    case "nullable":
      return typeName(def.innerType ?? def.type);
    case "enum":
    case "ZodEnum": {
      const values = def.entries ? Object.values(def.entries) : (def.values ?? []);
      return values.length ? values.join("|") : "enum";
    }
    case "array":
    case "ZodArray":
      return `${typeName(def.element ?? def.type)}[] (repeat the flag or comma-separate)`;
    case "union":
      return (def.options ?? []).map((o: z.ZodTypeAny) => typeName(o)).join("|");
    default:
      return typeof kind === "string" ? kind.replace(/^Zod/, "").toLowerCase() : "value";
  }
}

function isOptional(schema: z.ZodTypeAny): boolean {
  return schema.safeParse(undefined).success;
}

function toolHelp(tool: ToolEntry): string {
  const bare = (tool.positional ?? []).map((p) => `<${p}>`).join(" ");
  const lines = [`bugherd-mcp ${tool.name}${bare ? ` ${bare}` : ""} [--param value]`, ``, `  ${tool.description}`, ``];
  const entries = Object.entries(tool.shape);
  if (entries.length === 0) {
    lines.push(`  (no parameters)`);
  } else {
    lines.push(`Parameters:`);
    const required = entries.filter(([, s]) => !isOptional(s as z.ZodTypeAny));
    const optional = entries.filter(([, s]) => isOptional(s as z.ZodTypeAny));
    for (const [name, s] of [...required, ...optional]) {
      const schema = s as z.ZodTypeAny;
      const flag = `  --${name} <${typeName(schema)}>`;
      const tags = [isOptional(schema) ? "optional" : "required", schema.description].filter(Boolean).join(" — ");
      lines.push(flag.length < 46 ? `${flag.padEnd(46)}${tags}` : `${flag}\n${" ".repeat(46)}${tags}`);
    }
  }
  return lines.join("\n");
}

function usage(tools: Map<string, ToolEntry>): string {
  return [
    `bugherd-mcp: BugHerd tasks, comments and attachments, as an MCP server and as a CLI.`,
    `Runs as an MCP server with no arguments, and as a CLI otherwise. \`bugherd\` is the same program.`,
    ``,
    `Usage:`,
    `  bugherd-mcp                              run as an MCP server on stdio (no args)`,
    `  bugherd-mcp <tool> [args] [--param value] call one tool and print the result`,
    `  bugherd-mcp tools [filter]               list the ${tools.size} tools (optionally filtered)`,
    `  bugherd-mcp help <tool>                  show a tool's parameters`,
    ``,
    `A task ID is the global ID (30000001) or "#67" for the board's local number.`,
    `Without BUGHERD_PROJECT_ID set, every project tool needs --project (an ID or the exact name).`,
    ``,
    `Examples:`,
    `  bugherd-mcp whoami`,
    `  bugherd-mcp list_projects`,
    `  bugherd-mcp list_tasks --project "Northwind site" --status pending`,
    `  bugherd-mcp get_task "#42" --project 12345`,
    `  bugherd-mcp move_task "#42" "In Progress" --project 12345`,
    `  bugherd-mcp add_comment "#42" "Fixed on staging." --project 12345 --is_private`,
    `  BUGHERD_PROJECT_ID=12345 bugherd-mcp get_attachment "#40" --screenshot`,
    ``,
    `The API key comes from BUGHERD_API_KEY or ~/.config/bugherd-mcp/api-key, same as the server.`,
    `With several profiles (api-key-<name>), every tool takes --account <name>,`,
    `unless BUGHERD_PROFILE=<name> picks one.`,
  ].join("\n");
}

/** Run one CLI invocation. Returns the process exit code. */
export async function runCli(argv: string[], tools: Map<string, ToolEntry>): Promise<number> {
  const [command, ...rest] = argv;

  if (!command || command === "--help" || command === "-h" || command === "help") {
    const target = command === "help" ? rest[0] : undefined;
    if (target) {
      const tool = tools.get(target);
      if (!tool) {
        console.error(`Unknown tool "${target}". Run \`bugherd-mcp tools\` to list them.`);
        return 1;
      }
      console.log(toolHelp(tool));
      return 0;
    }
    console.log(usage(tools));
    return 0;
  }

  if (command === "tools" || command === "list") {
    const filter = rest[0]?.toLowerCase();
    const width = Math.max(...[...tools.keys()].map((n) => n.length)) + 2;
    let shown = 0;
    for (const tool of tools.values()) {
      const haystack = `${tool.name} ${tool.description}`.toLowerCase();
      if (filter && !haystack.includes(filter)) continue;
      console.log(`${tool.name.padEnd(width)}${tool.description.split(". ")[0]}`);
      shown++;
    }
    if (shown === 0) console.error(`No tools match "${rest[0]}".`);
    return shown === 0 ? 1 : 0;
  }

  const tool = tools.get(command);
  if (!tool) {
    console.error(`Unknown tool "${command}". Run \`bugherd-mcp tools\` to list them.`);
    return 1;
  }

  const parsedArgv = parseArgv(rest);
  const positional = parsedArgv.positional;
  // --save-to and --save_to both name save_to.
  const flags: Record<string, string[] | true | false> = {};
  for (const [key, value] of Object.entries(parsedArgv.flags)) {
    flags[key in tool.shape ? key : key.replace(/-/g, "_")] = value;
  }

  if (flags.help === true || flags.h === true) {
    console.log(toolHelp(tool));
    return 0;
  }

  const slots = tool.positional ?? [];
  if (positional.length > slots.length) {
    const extra = positional[slots.length];
    console.error(
      slots.length
        ? `Unexpected argument "${extra}". ${tool.name} takes ${slots.map((s) => `<${s}>`).join(" ")} and --name value parameters; quote an argument that has spaces.`
        : `Unexpected argument "${extra}". ${tool.name} takes --name value parameters; run \`bugherd-mcp help ${tool.name}\`.`,
    );
    return 1;
  }
  for (const [i, value] of positional.entries()) {
    const name = slots[i]!;
    if (flags[name] !== undefined) {
      console.error(`Give ${name} either as an argument or as --${name}, not both.`);
      return 1;
    }
    flags[name] = [value];
  }

  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flags)) {
    const field = tool.shape[key] as z.ZodTypeAny | undefined;
    if (!field) {
      console.error(`Unknown parameter "--${key}" for ${tool.name}. Run \`bugherd-mcp help ${tool.name}\`.`);
      return 1;
    }
    args[key] = coerce(field, value);
  }

  const parsed = z.object(tool.shape).safeParse(args);
  if (!parsed.success) {
    console.error(`Invalid arguments for ${tool.name}:`);
    for (const issue of parsed.error.issues) {
      const where = issue.path.length ? `--${issue.path.join(".")}` : "(arguments)";
      console.error(`  ${where}: ${issue.message}`);
    }
    console.error(`\nRun \`bugherd-mcp help ${tool.name}\` for the full parameter list.`);
    return 1;
  }

  const result = await tool.handler(parsed.data);
  const text = result.content.map((c) => c.text).join("\n");
  if (result.isError) {
    console.error(text);
    return 1;
  }
  console.log(text);
  return 0;
}
