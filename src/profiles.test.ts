import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CREDENTIAL_VARS,
  SetupError,
  accountMode,
  configDir,
  listProfiles,
  projectPinned,
  resolveCredentials,
  sameMode,
  setupMessage,
} from "./profiles.js";

let dir: string;
const put = (name: string, value = "x") => fs.writeFileSync(path.join(dir, name), value);
const setupErrorOf = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected an error");
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugherd-profiles-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("configDir", () => {
  test("BUGHERD_CONFIG_DIR overrides ~/.config/bugherd-mcp", () => {
    expect(configDir({ BUGHERD_CONFIG_DIR: "/tmp/x" })).toBe("/tmp/x");
    expect(configDir({})).toBe(path.join(os.homedir(), ".config", "bugherd-mcp"));
  });
});

describe("listProfiles", () => {
  test("a key file is a profile, default first, and other files are ignored", () => {
    for (const f of ["api-key-work", "api-key", "api-key-acme", "project-id-solo", "api-key-bad.name", "api-key.bak"]) put(f);
    expect(listProfiles(dir)).toEqual(["default", "acme", "work"]);
  });
  test("api-key-default isn't a second default profile", () => {
    put("api-key-default");
    put("api-key-work");
    expect(listProfiles(dir)).toEqual(["work"]);
    put("api-key");
    expect(listProfiles(dir)).toEqual(["default", "work"]);
  });
  test("a missing folder has no profiles", () => {
    expect(listProfiles(path.join(dir, "nope"))).toEqual([]);
  });
});

describe("accountMode", () => {
  test("no profiles or one profile is single-account", () => {
    expect(accountMode({}, dir)).toEqual({ kind: "single", profile: "default", pinned: false });
    put("api-key-work");
    expect(accountMode({}, dir)).toEqual({ kind: "single", profile: "work", pinned: false });
  });
  test("several profiles make the agent pick", () => {
    put("api-key");
    put("api-key-work");
    expect(accountMode({}, dir)).toEqual({ kind: "multi", profiles: ["default", "work"] });
  });
  test("BUGHERD_PROFILE pins the account", () => {
    put("api-key");
    put("api-key-work");
    expect(accountMode({ BUGHERD_PROFILE: "work" }, dir)).toEqual({ kind: "single", profile: "work", pinned: true });
  });
  test("every per-account credential in the env block pins the default profile", () => {
    put("api-key");
    put("api-key-work");
    expect(CREDENTIAL_VARS).toEqual([
      "BUGHERD_API_KEY",
      "BUGHERD_API_KEY_FILE",
      "BUGHERD_PROJECT_ID",
      "BUGHERD_PROJECT_ID_FILE",
      "BUGHERD_USER_ID",
      "BUGHERD_USER_ID_FILE",
      "BUGHERD_USER_EMAIL",
      "BUGHERD_USER_EMAIL_FILE",
    ]);
    for (const v of CREDENTIAL_VARS) {
      expect(accountMode({ [v]: "1" }, dir)).toEqual({ kind: "single", profile: "default", pinned: true });
    }
  });
  test("column labels and tuning variables don't pin the account", () => {
    put("api-key");
    put("api-key-work");
    expect(accountMode({ BUGHERD_COLUMN_DONE: "Done", BUGHERD_MAX_RETRIES: "1" }, dir).kind).toBe("multi");
  });
});

describe("sameMode", () => {
  test("compares the profile or the profile list", () => {
    expect(sameMode({ kind: "single", profile: "a", pinned: false }, { kind: "single", profile: "a", pinned: true })).toBe(true);
    expect(sameMode({ kind: "multi", profiles: ["a", "b"] }, { kind: "multi", profiles: ["a", "b"] })).toBe(true);
    expect(sameMode({ kind: "multi", profiles: ["a", "b"] }, { kind: "multi", profiles: ["a", "c"] })).toBe(false);
    expect(sameMode({ kind: "single", profile: "a", pinned: false }, { kind: "multi", profiles: ["a"] })).toBe(false);
  });
});

describe("projectPinned", () => {
  test("only BUGHERD_PROJECT_ID or its _FILE pins the project", () => {
    expect(projectPinned({})).toBe(false);
    expect(projectPinned({ BUGHERD_API_KEY: "k", BUGHERD_PROFILE: "work" })).toBe(false);
    expect(projectPinned({ BUGHERD_PROJECT_ID: "12345" })).toBe(true);
    expect(projectPinned({ BUGHERD_PROJECT_ID_FILE: "/p" })).toBe(true);
  });
});

describe("resolveCredentials", () => {
  test("reads the profile's files, the default profile from the files without a suffix", () => {
    put("api-key-work", "key-w\n");
    put("user-email-work", "sam@example.com");
    put("api-key", "key-d");
    put("user-id", "67890");
    expect(resolveCredentials({}, "work", dir)).toEqual({
      apiKey: "key-w",
      projectId: undefined,
      userId: undefined,
      userEmail: "sam@example.com",
    });
    expect(resolveCredentials({}, "default", dir)).toEqual({
      apiKey: "key-d",
      projectId: undefined,
      userId: 67890,
      userEmail: undefined,
    });
  });
  test("a project-id file in the config folder is never read as a default", () => {
    put("api-key");
    put("project-id", "111");
    put("project-id-work", "222");
    put("api-key-work");
    expect(resolveCredentials({}, "default", dir).projectId).toBeUndefined();
    expect(resolveCredentials({}, "work", dir).projectId).toBeUndefined();
  });
  test("the project comes only from BUGHERD_PROJECT_ID, then BUGHERD_PROJECT_ID_FILE", () => {
    put("api-key");
    put("pinned", "333\n");
    const file = path.join(dir, "pinned");
    expect(resolveCredentials({ BUGHERD_PROJECT_ID: "999", BUGHERD_PROJECT_ID_FILE: file }, "default", dir).projectId).toBe("999");
    expect(resolveCredentials({ BUGHERD_PROJECT_ID_FILE: file }, "default", dir).projectId).toBe("333");
    const err = setupErrorOf(() => resolveCredentials({ BUGHERD_PROJECT_ID_FILE: path.join(dir, "nope") }, "default", dir));
    expect(err).toBeInstanceOf(SetupError);
    expect(err.message).toContain("missing or empty");
  });
  test("the env var comes before its _FILE, which comes before the profile file", () => {
    put("api-key", "from-profile");
    put("other", "from-file");
    const file = path.join(dir, "other");
    expect(resolveCredentials({ BUGHERD_API_KEY: "from-env", BUGHERD_API_KEY_FILE: file }, "default", dir).apiKey).toBe("from-env");
    expect(resolveCredentials({ BUGHERD_API_KEY_FILE: file }, "default", dir).apiKey).toBe("from-file");
    expect(resolveCredentials({}, "default", dir).apiKey).toBe("from-profile");
  });
  test("a missing key names the profile's key file", () => {
    const err = setupErrorOf(() => resolveCredentials({}, "work", dir));
    expect(err).toBeInstanceOf(SetupError);
    expect(err.message).toStartWith('BugHerd isn\'t set up for the profile "work": no API key found.');
    expect(err.message).toContain(`install -m 600 /dev/stdin ${path.join(dir, "api-key-work")}`);
  });
  test("a non-numeric user ID is a setup error", () => {
    put("api-key");
    put("user-id", "sam");
    const err = setupErrorOf(() => resolveCredentials({}, "default", dir));
    expect(err).toBeInstanceOf(SetupError);
    expect(err.message).toBe('BUGHERD_USER_ID must be a numeric BugHerd user ID, got "sam".');
  });
  test("an invalid profile name is a setup error, not a path", () => {
    expect(() => resolveCredentials({}, "../x", dir)).toThrow(SetupError);
  });
});

describe("setupMessage", () => {
  test("never contains a secret and tells the agent not to ask for the key", () => {
    const msg = setupMessage("default", "/home/me/.config/bugherd-mcp/api-key");
    expect(msg).toStartWith("BugHerd isn't set up: no API key found.");
    expect(msg).toContain("don't ask for the key in the chat");
    expect(msg).toContain("mkdir -p -m 700 /home/me/.config/bugherd-mcp");
    expect(msg).not.toContain("project-id");
  });
});
