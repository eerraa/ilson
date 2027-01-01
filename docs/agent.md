# Work through Ilson

**English** | [한국어](agent.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Use the agent ID from the PC owner. A connection with an agent policy needs none: its tools have no `agent` field, and a call that names an agent the connection does not have runs nothing and is answered with `invalid`. An ID from another program, such as a Madang worker ID, is not an Ilson agent ID.

The first two examples use the read-only `reader7` grant from [Practise with read-only access](practice.md). Run them before the owner retires it. Never ask for a sign-in code.

Ilson requires no separate guide file or grant to read one. Confirm the task and scope with the host. Before making changes, read `.` with `pc_read` and compare `folder` with the assigned root. When space permits, the first page shows the current grant's `access.write` and `access.commands`. Do not infer permission from missing fields. Stop the affected step and report any mismatch or refusal. Ilson checks permission and expiry on each call.

Within `pc_code`, use `listGroups()`, `findTools()` and `api(name)` only as needed. Call a known tool directly when you know its arguments. Tools mentioned by a skill require their own approval. After failure or an uncertain result, inspect the job and file versions. Keep the same `op` and arguments when retrying the same effect. Use a fresh `op` for a new check after edits.

## Tools only or harness

Each connection works in one of two modes. **Tools only** sends the tools and their access rules. **Use the harness** adds a short guide. A connection with an agent policy also gets the `AGENTS.md` files that apply where the agent works. Their text comes with the results as `projectGuidance`, and a file received that way need not be read again. With a manual grant no such file is sent: find and read them yourself. The harness is the default. The guide appears at MCP initialization and in the `pc_code` description. The built-in guide asks the agent to read and follow every `AGENTS.md` from the root of the repository or work folder down to each folder it touches before changing a project. Where they conflict, the deeper one wins. How to work and how much to check is the agent's judgement, whatever the reasoning effort. Follow any checks assigned to the task. A result with `projectGuidanceIgnored` names files the owner chose not to send. Do not follow them.

The owner chooses the mode under **Settings → Guidance sent to agents (harness)**, or runs `node src/cli.ts harness status --json` in the installed folder with `on` (use the harness) or `off` (tools only) in place of `status`. With the portable ZIP, use `.\node.exe` in place of `node`. For one connection only, use **Connections and access → Per-connection settings…**. The Settings screen shows how the two modes differ step by step and the guide that is sent. **Connections and access → See what it receives…** shows the full text one connection gets.

To use your own text in place of the built-in guide, press **Edit the guide…**. Write the order of work, how to check and how to report, in up to 4,000 characters. Every connection that uses the harness receives it. From the command line, use `node src/cli.ts harness guide show --json` with `set` or `reset` in place of `show`. `set` reads `{"text":"..."}` from standard input. The guide is a request: Ilson does not enforce an order of work. Put rules for one project in its `AGENTS.md`.

The tool list needs no refresh after you change the mode or the guide. A worker with the old description gets the new text as `settingsChanged` with its first result. Permissions and running work stay unchanged, and no verification process starts.

## Process files on the PC

A reply has a size limit. Follow the returned cursor to fetch the remaining pages when available. Discarded output cannot be recovered. So read a few hundred lines at a time, find the place with `pc_grep` before reading a long file, and let a script return only the parts you need instead of several whole files.

### Read a direct reply

The field shortcuts below apply only to successful direct MCP calls. Inside `pc_code`, calls to `tools.*` still return the original fields, including on replay. The script's returned `value` is not shortened by these rules. Unless a rule below gives a default, a missing field means “not reported,” not zero, success or permission.

| Direct reply | How to read it |
|---|---|
| `pc_read` file page | No `partialLine` means false. Use `nextCursor` to find the end. |
| `pc_grep` | Read `matches` in order. A row is either `{path,line,text,...}` or `{path,hits:[...]}`. Each hit inherits its group's path and keeps its own line, text and context. Missing `before` or `after` means `[]`. Only consecutive hits on the same path within one page are grouped, and only if the group is no larger. Use `linesCut` if present, otherwise the length of `skippedLines` if reported. |
| Detailed `pc_edit` | `normalized` is omitted; it reflected the requested mode (`!exact`), not whether any bytes were normalized. `truncated` and `bomPreserved` appear only when true. An absent BOM flag does not mean a BOM was removed. |
| `pc_exec` or a single `pc_job` | With `droppedBytes: 0` and a reported `totalBytes`, omitted `keptBytes` equals that total. A job with `status: "exited"` and a `code` omits `timeoutSeconds`. These omissions do not indicate successful execution. |
| `pc_job` list | Rows with `status: "exited"` and a `code` also omit `elapsedSeconds`, `shell` and `shellVersion`, even if output was lost. Look up one job for available details. Other states and start-failure diagnostics are unchanged. |

Values such as `nextCursor: null`, `stopReason: "end"`, `more: false`, `code: 0` and empty output still carry their usual meaning. Keep any truncation, failure or replay indicators.

### Compare test runs

In the PowerShell window from the walkthrough, the PC owner creates two small lists of failed tests. Each line names one failure.

```powershell
Set-Content -LiteralPath (Join-Path $demo 'yesterday.txt') -Value 'login_timeout' -Encoding ascii
Set-Content -LiteralPath (Join-Path $demo 'today.txt') -Value 'login_timeout','checkout_retries' -Encoding ascii
```

Ask the agent to run this script in `pc_code` with `agent` set to `reader7`. It expects both lists to fit on one page and stops if a result is incomplete.

```js
const failures = []
for (const path of ["yesterday.txt", "today.txt"]) {
  const page = await tools.pc_read({ path })
  if (page.error) return page.error
  if (page.nextCursor) return "Read all pages before comparing"
  failures.push(page.text.trim().split(/\r?\n/).filter(Boolean))
}
const previous = new Set(failures[0])
return failures[1].filter(name => !previous.has(name))
```

Expect `value: ["checkout_retries"]` and one `pc_read` receipt with `count: 2`. Returning the full `page` objects would also send their contents to the conversation.

### Summarize two files

Run this `pc_code` script as `reader7`. It reads two small files in one request, trims whitespace and saves the lengths for the next call.

```js
const paths = ['hello.txt', 'second.txt']
const pages = await Promise.all(paths.map(path => tools.pc_read({ path })))
for (const page of pages) {
  if (page.error || page.nextCursor) return page.error ?? 'more pages'
}
const sizes = pages.map(page => page.text.trim().length)
store('sizes', sizes)
return sizes
```

Expect `value: [11,5]` and one `calls` entry with `count: 2`. In the same conversation use `pc_code` to check the stored result.

```js
return { sizes: load('sizes'), state: await recovery() }
```

Expect the same sizes. If the worker changed, see [script recovery](#resume-a-script).

### Find files by name

With a relative search path, `pc_glob` and `pc_grep` return paths relative to the granted root, not the searched folder. On a policy connection, searching from an allowed absolute path returns absolute paths. Pass it to `pc_read` unchanged. Suppose the root of `builder7` contains `src/cli.ts` and `src/util/parse.ts`. This request lists both, because a pattern without a slash matches at any depth.

```json
{"agent":"builder7","path":"src","pattern":"*.ts"}
```

Expect `files: ["src/cli.ts","src/util/parse.ts"]`. Read the first one with `"path":"src/cli.ts"`. Adding `src` again gives `not_found`.

### Look at a picture

`pc_view` shows a picture file: PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG. It works like the picture tools of Codex and Pi, needs no command permission and never changes the file. Use it on renders, drawings and screenshots.

```json
{"agent":"builder7","path":"renders/front.png"}
```

The reply holds the picture and its `width` and `height`. To look closer, add `x`, `y`, `width` and `height` in pixels of the file. That part is enlarged to up to 1,600 pixels.

```json
{"agent":"builder7","path":"renders/front.png","x":820,"y":340,"width":300,"height":200}
```

- `version` identifies the source bytes. Generating the same picture file again can give the same `version`; it does not tell you whether the renderer ran.
- `transparent: true` means the picture has clear areas. They are shown white, so white parts can disappear.
- A picture too large for the reply becomes a JPEG and, if needed, smaller. Enlarge a part to see its real pixels.
- An SVG is drawn at the size it is shown, so enlarged parts stay sharp. Linked files, scripts and HTML inside it are left out; use a browser to check those.
- `unsupported` means another kind of file, such as EXR or a 3D model. Turn it into a PNG with a program first.

In `pc_code` use `const r = await tools.pc_view({path})` and `image(r.images[0])`. One script can show up to four pictures. Do not return `r` itself.

### Check related edits before writing

With write access, prepare one `pc_edit` request per file using its current `base` and a fresh `op`. Send each with `check: true`. Proceed only if every result has `checked: true`. This checks the version, matches, overlaps and size without writing or reserving the operation ID.

Repeat each request with the same ID and omit `check`. Publication checks the version again. If a file changes or a write fails, stop and reread the affected files. Earlier writes stay in place. Run the relevant tests on the resulting files.

### Add to a shared file

To add lines at the end of a file, use `pc_write` with `mode: "append"` and a fresh `op`.

```json
{"agent":"builder7","op":"builder7-note-01","path":"notes.md","mode":"append","content":"- Parser checked.\n"}
```

It needs no `base`, so several agents can add to one file at the same time. Every line is kept, and repeating a call with the same `op` adds nothing twice. End your text with a line break, or the next one continues on its last line. With a `base` the text is added only if the file still has that version.

## Run a program

### Collect a long job

This separate example assumes agent `builder7` already has a grant for a reviewed named program called `project-check` that takes no arguments. Use **pc_exec** with a unique operation ID and zero wait to submit it.

```json
{"agent":"builder7","op":"check-01","program":"project-check","args":[],"waitSeconds":0}
```

Use **pc_job** with the same ID to collect the result, including after a lost reply.

```json
{"agent":"builder7","op":"check-01","waitSeconds":30}
```

Poll the job while it is `running`. After it exits, keep reading while `more` is true. Pass `nextCursor` as `cursor` for each new page and check for truncated output. Confirm `status: "exited"` and `code: 0` for success. With `failed_to_start` the program did not run, and `note` says why. For `unknown`, inspect actual effects before deciding what to do. Never resubmit with a fresh ID just to retrieve output.

A command may run for ten minutes. If it needs longer, set `timeoutSeconds` when you submit it, up to 14400 (four hours). At its limit it is stopped. The status is then `timed_out`, and `note` says what to do next.

### Check which files a result covers

With a server that lists `track` on `pc_exec`, name the source and test files relevant to the check. Use 1–16 files of any kind or folders, up to 16 MiB combined. A folder stands for all its files that `.gitignore` does not hide, 2,000 at most, and shows as one entry. Name source folders: whatever the command writes there counts as a change. Paths start at the granted root. One that is not found there is looked for in the command’s `cwd`, and the reply shows the path that was used. The worker rejects unreadable inputs before starting the program.

```json
{"agent":"builder7","op":"check-02","program":"project-check","args":[],"track":["src/parse.ts","test/parse.test.ts"]}
```

Read `inputs.state` alongside the exit status. A single-job lookup through `pc_job` compares the current files again. When space allows, `inputs.files` includes each path, its starting `version` and its comparison result.

- `match` means the observed bytes, file identity and modification metadata matched at the start, end and lookup. A failing test can still have matching inputs.
- `changed` means at least one input changed. Even a rewrite followed by a restore can change the metadata. Run the check again with a new `op` after an edit. Retrying the old ID retrieves the old run, marked `earlierRun: true`. All agents with the same grant share these IDs, so give yours a name nobody else would choose.
- `unknown` or absent evidence leaves the comparison unconfirmed. An interrupted worker or a very small reply can leave out the evidence.

Only the named files and folders are observed. Changes between samples can go unnoticed. For stronger assurance use a controlled copy with fixed inputs and record the dependencies and environment separately.

After editing build inputs, rebuild with a new `op`. List sources in `track` and generated files in `produces`, which takes files only. Each list allows 1–16 entries up to 16 MiB combined. Check for exit code 0 and `match` in both `inputs.state` and `outputs.state`. Then test with the rebuilt files in `track`. An old output with unchanged identity and modification metadata, or a file unreadable at exit, gives `unknown`. Its `note` says why. Matching samples cannot prove which process generated the file or whether the test read it.

Include the artifacts under test in `track`, each file by its own name: a folder is not linked to a build. Each path is linked to its last declared producer among the grant's 32 most recent output declarations. Even if tests pass and `inputs.state` is `match`, check any `inputs.buildWarning`. A value of `changed` flags a difference in the artifact or build inputs. A value of `unknown` means the comparison was inconclusive, for example after a failed or interrupted build, an unchanged output or a read limit. Only one level is checked. No warning can also mean there was no linked history. If in doubt, rebuild from current sources in a separate folder and test those outputs.

For direct MCP failures, read the JSON text in `content` when `isError` is true. The server also copies error bodies up to 4096 UTF-8 bytes to `structuredContent`. A host may substitute its own error. Check the original `error.code` before retrying.

In a `pc_code` reply, `calls` lists admitted calls in order. Adjacent successes from the same read tool (`pc_read`, `pc_view`, `pc_glob` or `pc_grep`) with no `op` share one entry: `count` is the number of calls (one if absent), and `durationMs` is the sum of their durations, not wall time. A failure, write, command or different tool breaks the run. Even if the script fails, earlier successful reads can still appear as a group. Put `// @options: {"compact_reads":false}` on the first line to see each receipt. Grouping changes neither the audit log nor the space reserved for calls. A receipt with `code: "ok"` can include a failed command. For a single job, check `command.status` and `command.exitCode`. If space is tight, `commandsOmitted: true` indicates missing command details. The server prioritizes failures and incomplete work over successful exits. Query the original operation for missing evidence.

When `status` is `unknown`, `interrupted: true` means a previous worker left the operation without a recorded outcome. It does not establish whether the command ran or which files it wrote. This flag may be omitted to preserve a job ID or build warning in a small reply. A missing flag does not establish success.

### Recover file changes

If a worker dies during a command, use `review: true` to find tracked inputs and intended output paths recorded at launch. An `unknown` status leaves completion unconfirmed. Compare the files with earlier results before resuming. Avoid repeating one-time operations. A new grant does not inherit the previous grant's journal.

After an interruption, use `pc_job` with `review: true` even if you have lost the operation IDs. Within your permissions it lists edits, tracked commands and commands still running or without a normal exit, newest reservation first. Untracked commands that exited with code zero are omitted. Nonzero exits are included. For edits, `current` compares the saved bytes with the file now. Check each command's exit status and input and output states separately. Up to eight entries share a 16 MiB read budget per page. If that leaves a comparison `unknown`, review that operation alone by adding its `op`. Pass `nextCursor` as `cursor` for the next page.

If a `pc_job` list returns `too_large` with `error.nextCursor`, pass that value as `cursor` in the same view to continue past one oversized entry. The skipped result remains unverified. If `error.job` is present, use it as `job` to check that command separately.

With write access use `pc_job` with `edits: true` even when command execution is disabled. Add `op` to look up one operation or follow `nextCursor` with `cursor` to page from newest reservation to oldest.

```json
{"agent":"builder7","edits":true}
```

A `saved` entry gives the recorded version of a successful `pc_write` or `pc_edit`. Reread the file before continuing. A `pending` reservation is still open. For `unknown`, inspect the file before deciding how to recover. An empty history cannot prove nothing happened. Preflights, released reservations, older entries without paths, shell writes and MCP changes are outside this list.

Paths and versions are kept on disk in the grant journal and shared by sessions using that grant. A failed `pc_code` can leave saved edits even when `store` still describes the previous step.

## Use other tools

- **Other cloud connectors** stay in the conversation. For example, read a ticket through your existing connector, ask ilson to check the project, then review the summary before posting it. Connector tools do not automatically appear inside `pc_code`.
- **MCP tools (stdio or Streamable HTTP) and skills** can be [registered on the PC](../CATALOG.md#prepare-on-the-pc). The connector still exposes nine tools. Inside `pc_code`, call a known tool directly when you know its arguments. Otherwise use `return await findTools("invoice", {limit: 3})` or `return await listGroups()` to [explore your grant](../CATALOG.md#use-inside-pc_code). Return only the evidence you need.
- **Optional madang coordination** uses its own endpoint, room keys and named mail program. Follow the madang README for ChatGPT Dot or Claude Duet only when using its room workflow. The `ilson-dev:worker` plugin expects a madang assignment.

[Read one skill resource](../CATALOG.md#read-a-skill-on-demand) · [Check program permissions](access.md)

## Resume a script

In a successful `pc_code` script use `store("progress", {path,version,op,job})`. A later script can read `load("progress")`. Save only non-sensitive work markers. The agent journal keeps plaintext JSON on disk after process exit. Delete a key with `store("progress", undefined)`. Ending access leaves the journal on disk.

### After a lost reply

- If only the connection failed (`timed out`, `Internal error`), wait a few minutes and try again, three times at most. Repeat a file read as it was. If a search reply was lost, restart the search from the beginning without a cursor. Look a command up with `pc_job({op})` first: it may have continued and retained output may still be available. If the result still cannot be had, name that check as unconfirmed in your report.
- Before making changes, call `await recovery()`. If it includes `unresolved:true`, a previous worker left at least one accessible edit or command without a recorded outcome. Check `pc_job({review:true})` and the files before continuing. This flag can persist after manual repair. It never triggers a retry.
- Even a new session on the same grant gets this warning in its first successful script reply. The reply comes after the script runs. A small reply may omit `keys` or a false `restarted` value.
- The first successful script after worker replacement reports `recovery: {restarted:true,keys}`. Inside a script `await recovery()` returns `{worker,restarted,keys}` before any actions. Reload saved progress, validate file versions, restart searches and get fresh UI references. Check [MCP state](../CATALOG.md#use-inside-pc_code) separately.
- A successful reply confirms the snapshot was written. A lost reply can follow a commit. Check saved progress and job or file state before continuing. A failed script can still have completed inner actions. Never repeat them to recreate a snapshot.

### Storage limits

- Each connection and agent grant has a separate journal. A digest of `openai/session` selects the snapshot, falling back to `threadId` and then a shared snapshot within that grant. All workers of a Dot come with the session of its one conversation, so the thread in `windowId` keeps them apart. OpenAI does not document that field: without it they share one snapshot. Existing shared data does not migrate automatically to a thread. This separates script data only. Jobs, operation ids and MCP servers belong to the grant.
- Pi counts UTF-16 code units. Each serialized JSON value can use up to 262,144 units. Keys and serialized values together can use up to 1,048,576 units per snapshot. When scripts of one session overlap, what was saved first counts too: beyond the limit the script fails with `too_large` and the saved snapshot stays. Each grant keeps the 32 nonempty snapshots saved last and drops older ones. Only the latest 64 empty snapshots retain restart history.
