import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BugherdClient } from "./bugherd-client.js";

const realFetch = globalThis.fetch;
let calls: { url: string; init: RequestInit }[];
let dir: string;

beforeEach(() => {
  calls = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugherd-client-"));
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ attachment: { id: 1, file_name: "x", url: "u" } }), { status: 201 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

const client = () => new BugherdClient({ apiKey: "k", projectId: "544351" });

describe("addAttachment", () => {
  test("a local file is sent as its raw bytes, typed by extension, with the name in file_name", async () => {
    const file = path.join(dir, "footer.js");
    fs.writeFileSync(file, "console.log(1);\n");
    await client().addAttachment(32006381, "my footer.js", file);

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(
      "https://www.bugherd.com/api_v2/projects/544351/tasks/32006381/attachments/upload?file_name=my%20footer.js",
    );
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("text/javascript;charset=utf-8");
    expect(await new Response(init.body).text()).toBe("console.log(1);\n");
  });

  test("a file with an unknown extension is sent as application/octet-stream", async () => {
    const file = path.join(dir, "dump.bin123");
    fs.writeFileSync(file, Buffer.from([0, 255, 1]));
    await client().addAttachment(1, "dump.bin123", file);

    const { init } = calls[0]!;
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/octet-stream");
    expect([...new Uint8Array(await new Response(init.body).arrayBuffer())]).toEqual([0, 255, 1]);
  });

  test("a URL source still goes to the JSON endpoint", async () => {
    await client().addAttachment(1, "a.png", "https://example.com/a.png");

    const { url, init } = calls[0]!;
    expect(url).toBe("https://www.bugherd.com/api_v2/projects/544351/tasks/1/attachments.json");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ attachment: { file_name: "a.png", url: "https://example.com/a.png" } });
  });
});
