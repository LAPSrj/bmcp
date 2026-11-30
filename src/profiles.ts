import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type Env = Record<string, string | undefined>;

export const DEFAULT_PROFILE = "default";
export const PROFILE_RE = /^[a-zA-Z0-9_-]+$/;
const KEY_FILE_RE = /^api-key(?:-([a-zA-Z0-9_-]+))?$/;

export class SetupError extends Error {}

export function configDir(env: Env): string {
  return env.BUGHERD_CONFIG_DIR || path.join(os.homedir(), ".config", "bugherd-mcp");
}

export interface ProfileFiles {
  apiKey: string;
  userId: string;
  userEmail: string;
}

/** The profile `default` uses the files without a suffix. A project ID is never read from this folder. */
export function profileFiles(dir: string, profile: string): ProfileFiles {
  const suffix = profile === DEFAULT_PROFILE ? "" : `-${profile}`;
  return {
    apiKey: path.join(dir, `api-key${suffix}`),
    userId: path.join(dir, `user-id${suffix}`),
    userEmail: path.join(dir, `user-email${suffix}`),
  };
}

/** Profiles that have an API key file, `default` first, then by name. */
export function listProfiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const names = entries.flatMap((f) => {
    const m = KEY_FILE_RE.exec(f);
    if (!m || m[1] === DEFAULT_PROFILE) return [];
    return [m[1] ?? DEFAULT_PROFILE];
  });
  return [...new Set(names)].sort((a, b) =>
    a === DEFAULT_PROFILE ? -1 : b === DEFAULT_PROFILE ? 1 : a.localeCompare(b),
  );
}

export type AccountMode =
  | { kind: "single"; profile: string; pinned: boolean }
  | { kind: "multi"; profiles: [string, ...string[]] };

export const CREDENTIAL_VARS = ["BUGHERD_API_KEY", "BUGHERD_PROJECT_ID", "BUGHERD_USER_ID", "BUGHERD_USER_EMAIL"].flatMap(
  (v) => [v, `${v}_FILE`],
);

/**
 * The env block picks the account when it sets BUGHERD_PROFILE or any
 * credential, because an env credential would otherwise apply to every
 * profile. Otherwise the agent picks one per call, but only when several
 * profiles exist.
 */
export function accountMode(env: Env, dir = configDir(env)): AccountMode {
  const pinnedProfile = env.BUGHERD_PROFILE?.trim();
  if (pinnedProfile) return { kind: "single", profile: pinnedProfile, pinned: true };
  if (CREDENTIAL_VARS.some((v) => env[v])) return { kind: "single", profile: DEFAULT_PROFILE, pinned: true };
  const profiles = listProfiles(dir);
  if (profiles.length < 2) return { kind: "single", profile: profiles[0] ?? DEFAULT_PROFILE, pinned: false };
  return { kind: "multi", profiles: profiles as [string, ...string[]] };
}

export function sameMode(a: AccountMode, b: AccountMode): boolean {
  if (a.kind === "single" && b.kind === "single") return a.profile === b.profile;
  if (a.kind === "multi" && b.kind === "multi") return a.profiles.join("\n") === b.profiles.join("\n");
  return false;
}

function readTrimmed(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The env block picks the project with BUGHERD_PROJECT_ID or its _FILE.
 * Without either, every project tool requires `project`, with no default.
 */
export function projectPinned(env: Env): boolean {
  return !!(env.BUGHERD_PROJECT_ID || env.BUGHERD_PROJECT_ID_FILE);
}

export interface Credentials {
  apiKey: string;
  /** Set only when the env block pins the project. */
  projectId?: string;
  userId?: number;
  userEmail?: string;
}

/** Each value: the env var, then its _FILE env var, then the profile's file (the project ID has no file). */
export function resolveCredentials(env: Env, profile: string, dir = configDir(env)): Credentials {
  if (!PROFILE_RE.test(profile)) {
    throw new SetupError(
      `The BugHerd profile "${profile}" isn't a valid name. BUGHERD_PROFILE must match ${PROFILE_RE}, because it's a file name suffix.`,
    );
  }
  const files = profileFiles(dir, profile);
  const lookup = (name: string, file: string) => {
    const fromFile = env[`${name}_FILE`] || file;
    return { value: env[name] || readTrimmed(fromFile), file: fromFile };
  };
  const key = lookup("BUGHERD_API_KEY", files.apiKey);
  if (!key.value) throw new SetupError(setupMessage(profile, key.file));
  const projectFile = env.BUGHERD_PROJECT_ID_FILE;
  const projectId = env.BUGHERD_PROJECT_ID || (projectFile ? readTrimmed(projectFile) : undefined);
  if (projectFile && !projectId) {
    throw new SetupError(`BUGHERD_PROJECT_ID_FILE points at ${projectFile}, which is missing or empty. Write the project ID there, or remove the variable.`);
  }

  // The API key belongs to the account, not a person, so comments without a
  // user_id or email post as anonymous.
  const rawUserId = lookup("BUGHERD_USER_ID", files.userId).value;
  const userId = rawUserId ? Number(rawUserId) : undefined;
  if (rawUserId && !Number.isInteger(userId)) {
    throw new SetupError(`BUGHERD_USER_ID must be a numeric BugHerd user ID, got "${rawUserId}".`);
  }
  const userEmail = lookup("BUGHERD_USER_EMAIL", files.userEmail).value;
  return { apiKey: key.value, projectId, userId, userEmail };
}

export function setupMessage(profile: string, keyFile: string): string {
  const forProfile = profile === DEFAULT_PROFILE ? "" : ` for the profile "${profile}"`;
  return [
    `BugHerd isn't set up${forProfile}: no API key found.`,
    "Ask the user to run this in their own terminal, and don't ask for the key in the chat:",
    "",
    `  mkdir -p -m 700 ${path.dirname(keyFile)}`,
    `  install -m 600 /dev/stdin ${keyFile}   # paste the key, press Enter, then Ctrl-D`,
    "",
    "The key comes from BugHerd → Settings → General. The file is read on every call, so no restart is needed.",
    "Setting BUGHERD_API_KEY in the server's env block works too, after a restart.",
  ].join("\n");
}
