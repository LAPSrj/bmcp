# bmcp

An MCP (Model Context Protocol) server **and CLI** for managing [BugHerd](https://bugherd.com) bug tracking tasks. It lets AI assistants (or you, from the terminal) list, create, update, move and comment on BugHerd tickets, and download or add their attachments.

## Features

- **Tasks**: list, view, create, update, and move tasks between columns
- **Comments**: list and add comments (public or private), posted as a configured default author
- **Attachments**: list, download (including the task's annotated screenshot), add from a URL or a local file, and delete
- **Columns, members & guests**: list the project's columns and the organization's team members and clients
- **Column label shortcuts**: map "pending", "in progress" and "done" to your column names
- **Board numbers**: every tool that takes a task accepts the global ID or `"#67"`, the number on the board
- **CLI**: every MCP tool is also a CLI subcommand, generated from the same registry
- **Starts without credentials**: until the key is set, every tool answers with the commands that set it, and a key written later works without a restart
- **Project named on every call, or pinned**: without `BUGHERD_PROJECT_ID`, every project tool requires a `project` (ID or name) and there's no default, so a call never lands in the wrong project
- **Several accounts**: each BugHerd API key file is a profile, and when there's more than one, every tool takes an `account` parameter

## Tools

| Tool | Description |
|---|---|
| `whoami` | Show the organization, the pinned project (if any), and who comments post as |
| `list_projects` | List the organization's projects with their IDs (active ones, or all with `archived`) |
| `get_project` | Get project details, members, guests, and columns |
| `list_columns` | List all columns/statuses in the project |
| `list_tasks` | List tasks with filters (status, priority, tag, assignee, etc.), each with its comment count |
| `get_task` | Get a single task by global ID or local #number |
| `create_task` | Create a new task/bug |
| `update_task` | Update task fields (description, priority, tags, assignee, etc.) |
| `move_task` | Move a task to a different column/status |
| `add_comment` | Add a comment to a task |
| `list_comments` | List all comments on a task |
| `list_attachments` | List attachments on a task |
| `get_attachment` | Download an attachment, or the task's annotated screenshot, to a file |
| `add_attachment` | Add an attachment from a public URL or an absolute local file path |
| `delete_attachment` | Delete an attachment |
| `list_members` | List organization team members |
| `list_guests` | List organization guests/clients |

`whoami` reads like this when `BUGHERD_PROJECT_ID` pins the project:

```
Organization: Acme (id: 50001)
Project: Northwind site (id: 12345)
Comments post as: user 67890
```

Without it, the second line reads `Project: none pinned. Every project tool requires `project` (an ID or the exact name); list_projects shows them.`

### Choosing the project

When the server's `env` block sets `BUGHERD_PROJECT_ID` (or `BUGHERD_PROJECT_ID_FILE`), every tool uses that project and none takes a `project` parameter.

Without either, every tool that acts on a project (all of them except `whoami`, `list_projects`, `list_members` and `list_guests`) requires `project`, and there's no default. It takes the project's ID or its name, matched without case. An active project wins over an archived one with the same name, and a name shared by two projects asks for the ID. A name that doesn't match gets an error that lists the active projects. Each result starts with the project it used:

```
Project: Northwind site (id: 12345)
Showing 2 of 2 tasks (page 1):
…
```

The project list is cached for 10 minutes and fetched again when a name isn't in it, so a new project works at once.

### Downloading attachments

`get_attachment` takes a `task_id` plus one selector:

- `attachment_id` or `file_name`: an attachment from the task. Both `get_task`
  and `list_attachments` print the name and ID, so either can be passed straight
  back in.
- `screenshot: true`: the screenshot BugHerd captures when the bug is reported.
  It isn't an attachment and doesn't appear in `list_attachments`, because it
  belongs to the task itself.

The file is **always written to disk** and the path returned, and its contents
are never returned inline, whatever the size or type. `save_to` sets the
destination, and without it the file goes to a temp directory. An existing file
is never overwritten. To view a downloaded image, read the returned path.

```
"Download the attachment on task #40 and show me what's wrong"
"Save the screenshot from task #40 to ~/Desktop/bug.jpg"
```

## Setup

### Prerequisites

- [Bun](https://bun.sh) runtime
- A BugHerd account with an API key (BugHerd → Settings → General)
- To pin a server to one project, its numeric ID (the number in the project's URL, `bugherd.com/projects/<id>`, or from `list_projects`)

### Install & build

```bash
bun install
bun run build
```

This type-checks the source with `tsc`, then bundles each entry point into a
single file in `dist/`:

- `index.js` (bins `bugherd-mcp` and `bugherd`): the MCP server with no
  arguments (stdio transport), and the CLI with any arguments
- `shared.js`: config resolution and the BugHerd client (`resolveConfig`,
  `createClient`) for scripts that import them directly. External scripts
  depend on this path, so keep it in the build.

The bundles include their dependencies, so `dist/` runs without
`node_modules`. Rebuild after `bun install` updates a dependency.

### Credentials

bmcp authenticates with a BugHerd API key, sent as HTTP Basic auth, because you set it up once in BugHerd's settings and there's no login to repeat. The key belongs to the organization, not a person, so it reaches every project in the organization.

The API key resolves from the first source that has it:

1. `BUGHERD_API_KEY` environment variable
2. `BUGHERD_API_KEY_FILE` environment variable (path to a file holding the key)
3. Default credential file `~/.config/bugherd-mcp/api-key` (mode `0600`)

The recommended setup is to write the key file once:

```bash
mkdir -p -m 700 ~/.config/bugherd-mcp
install -m 600 /dev/stdin ~/.config/bugherd-mcp/api-key     # paste the key, press Enter, then Ctrl-D
```

`install` reads the key from the terminal until Ctrl-D ends the input, so the key stays out of the command line and the shell history, and the file is mode `0600` from the start. If you paste the key without pressing Enter, press Ctrl-D twice.

Or put `BUGHERD_API_KEY` in the `env` block of your gitignored `.mcp.json`.

Until the key is set, the server still starts, and every tool answers with the commands above. It reads the file on every call, so you don't need to restart it after writing it.

The project comes only from the server's `env` block, never from a file in the config folder. Set `BUGHERD_PROJECT_ID` (or `BUGHERD_PROJECT_ID_FILE`, a path to a file holding the ID) in a repo's `.mcp.json` when that repo works on one BugHerd project. Leave it out where the agent works on several, and every call then names its project (see [Choosing the project](#choosing-the-project)). A `project-id` file in `~/.config/bugherd-mcp` isn't read.

The default comment author is optional and resolves the same way: `BUGHERD_USER_ID` (`~/.config/bugherd-mcp/user-id`) and `BUGHERD_USER_EMAIL` (`~/.config/bugherd-mcp/user-email`). Without one of these, or a `user_id`/`email` on the call, comments post as anonymous. If both are set, `user_id` wins. Find your ID with `list_members`.

To use several BugHerd accounts (organizations), give each one a profile name and write its files with the name as a suffix. The files without a suffix are the profile `default`.

```bash
install -m 600 /dev/stdin ~/.config/bugherd-mcp/api-key-northwind     # paste the key, press Enter, then Ctrl-D
```

When more than one profile exists, every tool takes a required `account` parameter that lists the profile names, and each result starts with the account it used. To tie a server to one account instead, set `BUGHERD_PROFILE` in its `env` block. Setting any credential variable there (`BUGHERD_API_KEY`, `BUGHERD_PROJECT_ID`, `BUGHERD_USER_ID`, `BUGHERD_USER_EMAIL` or their `_FILE` variants) also ties it to the profile `default`, because an env value would otherwise apply to every profile. The server watches the config folder, so adding or removing a profile updates the tools without a restart.

### Add to an MCP client

```json
{
  "mcpServers": {
    "bugherd": {
      "command": "bun",
      "args": ["/path/to/bmcp/dist/index.js"]
    }
  }
}
```

The server key is `bugherd`, so the tools are `mcp__bugherd__*`. Then ask things like:

- "Show me all critical bugs in Northwind site"
- "Create a bug: the login button doesn't work on mobile Safari"
- "Move task #42 to In Progress"
- "Download the screenshot on task #40 and tell me what's wrong with those cards"

## CLI mode

`dist/index.js` is also the CLI: with any arguments it calls one tool and prints the result, using the same tools, configuration and output as the MCP server. The bins `bugherd-mcp` and `bugherd` both point at it.

```bash
bun dist/index.js <tool> [args] [--param value]   # or: bun run cli <tool> ...
bun dist/index.js tools                           # list tools
bun dist/index.js help add_comment                # a tool's parameters
```

Parameters are `--name value` or `--name=value`, and `--save-to` works the same as `--save_to`. Booleans take `--flag` or `--no-flag`. Array parameters take a repeated flag or a comma-separated list, and `--assigned_to_id null` unassigns everyone. Tools that act on a task take the task as the first bare argument, and a few take more in order (`help <tool>` shows them):

| Tool | Bare arguments |
|---|---|
| `get_task`, `update_task`, `list_comments`, `list_attachments`, `get_attachment` | `<task_id>` |
| `create_task` | `<description>` |
| `move_task` | `<task_id> <column>` |
| `add_comment` | `<task_id> <text>` |
| `add_attachment` | `<task_id> <file_name> <url>` (a relative path is resolved against the current folder) |
| `delete_attachment` | `<task_id> <attachment_id>` |

A task is the global ID (`30000001`) or `"#67"` for the board number. Quote `"#67"` and any argument with spaces in the shell.

Without `BUGHERD_PROJECT_ID` in the shell, every project tool needs `--project` (the ID or the exact name); with it, `--project` doesn't exist.

```bash
bun dist/index.js whoami
bun dist/index.js list_projects
bun dist/index.js list_tasks --project "Northwind site" --status pending --priority critical
bun dist/index.js get_task "#42" --project 12345
bun dist/index.js create_task "Login button broken on mobile Safari" --project 12345 --priority important --tag_names mobile,auth
bun dist/index.js move_task "#42" "In Progress" --project 12345
bun dist/index.js add_comment "#42" "Fixed on staging, can you check it now?" --project 12345 --is_private
bun dist/index.js get_attachment "#40" --project 12345 --screenshot --save_to ~/Desktop/bug.jpg
env BUGHERD_PROJECT_ID=12345 bun dist/index.js list_tasks          # pin the project instead
bun dist/index.js list_columns --project 12345 --account northwind # with several profiles
BUGHERD_PROFILE=northwind bun dist/index.js list_projects          # same account, for every call in this shell
```

The exit code is 0 on success and 1 on an error, including a missing key, which prints the setup commands. `tools` and `help` work without credentials. To call it as `bugherd` from anywhere, run `bun link` in the repo, or add an alias to your shell profile:

```bash
alias bugherd='bun /path/to/bmcp/dist/index.js'
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `BUGHERD_API_KEY` | – | Your BugHerd API key. Required unless the key file exists. |
| `BUGHERD_API_KEY_FILE` | `~/.config/bugherd-mcp/api-key` | Path to a file holding the key (`api-key-<profile>` for a named profile) |
| `BUGHERD_PROJECT_ID` | – | Pins the server to this project, and no tool takes `project`. When it's unset (and so is `_FILE`), every project tool requires `project`. |
| `BUGHERD_PROJECT_ID_FILE` | – | Path to a file holding the project ID to pin. There's no default file. |
| `BUGHERD_USER_ID` | – | BugHerd user ID that comments post as by default |
| `BUGHERD_USER_ID_FILE` | `~/.config/bugherd-mcp/user-id` | Path to a file holding that user ID (`user-id-<profile>` for a named profile) |
| `BUGHERD_USER_EMAIL` | – | Email of the default comment author, used when no user ID is set |
| `BUGHERD_USER_EMAIL_FILE` | `~/.config/bugherd-mcp/user-email` | Path to a file holding that email (`user-email-<profile>` for a named profile) |
| `BUGHERD_PROFILE` | – | The profile this server uses. When it's unset and several profiles exist, every tool takes an `account` parameter. |
| `BUGHERD_CONFIG_DIR` | `~/.config/bugherd-mcp` | The folder with the credential files |
| `BUGHERD_COLUMN_PENDING` | – | Column name the "pending" shorthand maps to |
| `BUGHERD_COLUMN_IN_PROGRESS` | – | Column name the "in_progress" shorthand maps to |
| `BUGHERD_COLUMN_DONE` | – | Column name the "done" shorthand maps to |
| `BUGHERD_MAX_CONCURRENT_REQUESTS` | `5` | Max concurrent requests |
| `BUGHERD_MAX_RETRY_DELAY_MS` | `30000` | Max ms to wait on a 429 retry before giving up |
| `BUGHERD_MAX_RETRIES` | `3` | Max retries on a 429 response |

## Development

```bash
bun run dev           # run the MCP server from source
bun run cli whoami    # run a tool from source
bun test              # unit tests (config lookup, profiles, formatters, CLI parsing) and server and CLI tests over stdio
bun run build         # type-check with tsc, then bundle to dist/
```

Adding a tool is one `tool(name, description, shape, handler)` call in `src/index.ts`, which registers it with the MCP server and makes it a CLI subcommand.

| File | What's in it |
|---|---|
| `src/index.ts` | The tool registry, the `account` parameter, the config-folder watch, every tool definition |
| `src/cli.ts` | The CLI dispatcher: argument parsing, `tools`, `help` |
| `src/profiles.ts` | Profiles, credential resolution, the setup message |
| `src/shared.ts` | `resolveConfig` and `createClient`, project and task references, column shorthands, comment counts, output formatting, `saveFile` |
| `src/bugherd-client.ts` | API requests, the concurrency limit and 429 retries, task normalization, attachment upload and download |
| `llms-full.txt` | The tool manual for agents |

bmcp wraps the [BugHerd API v2](https://docs.bugherd.com/api). A few behaviours of the upstream API that it papers over, noted here because they aren't in BugHerd's docs and were confirmed against the live API:

- **Attachment and screenshot URLs are unsigned and public.** They point at
  `files.bugherd.com/<token>/<name>`, or for files sent to the upload endpoint
  at `bugherd-attachments.s3.us-west-2.amazonaws.com/<token>/attachment`, need no
  `Authorization` header, and are readable by anyone holding the URL. The
  server sends no credentials when fetching them and refuses to download from
  any other host.
- **An attachment's name has two spellings.** Inline on a task the field is
  `name`, and on `/attachments.json` it is `file_name`. `BugherdClient` normalizes
  both to `file_name`, so nothing outside the client sees `name`.
- **`?status=` filters the lifecycle state, not the column.** See the
  `list_tasks` tool description for the full caveat.

## License

[PolyForm Strict License 1.0.0](LICENSE.md)
