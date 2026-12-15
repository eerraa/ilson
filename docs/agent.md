# Work through Ilson

**English** | [한국어](agent.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Use the agent ID from the PC owner. The first two examples use the read-only `reader7` grant from [First run](start.md). Run them before the owner retires it. Never ask for a sign-in code.

## Process files on the PC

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

Expect `value: ["checkout_retries"]` and two successful read receipts. Returning the full `page` objects would also send their contents to the conversation.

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

Expect `value: [11,5]` and two successful reads in `calls`. In the same conversation use `pc_code` to check the stored result.

```js
return { sizes: load('sizes'), state: await recovery() }
```

Expect the same sizes. If the worker changed, see [script recovery](#resume-a-script).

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

Poll the job while it is `running`. After it exits, keep reading while `more` is true. Pass `nextCursor` as `cursor` for each new page and check for truncated output. Confirm `status: "exited"` and `code: 0` for success. For `unknown`, inspect actual effects before deciding what to do. Never resubmit with a fresh ID just to retrieve output.

## Use other tools

- **Other cloud connectors** stay in the conversation. For example, read a ticket through your existing connector, ask ilson to check the project, then review the summary before posting it. Connector tools do not automatically appear inside `pc_code`.
- **MCP tools (stdio or Streamable HTTP) and skills** can be [registered on the PC](../CATALOG.md#prepare-on-the-pc). The connector still exposes eight tools. Inside `pc_code`, call a known tool directly when you know its arguments. Otherwise use `return await findTools("invoice", {limit: 3})` or `return await listGroups()` to [explore your grant](../CATALOG.md#use-inside-pc_code). Return only the evidence you need.
- **Optional madang coordination** uses its own endpoint, room keys and named mail program. Follow the madang README for ChatGPT Dot or Claude Duet only when using its room workflow. The `ilson-dev:worker` plugin expects a madang assignment.

[Read one skill resource](../CATALOG.md#read-a-skill-on-demand) · [Check program permissions](access.md)

## Resume a script

In a successful `pc_code` script use `store("progress", {path,version,op,job})`. A later script can read `load("progress")`. Save only non-sensitive work markers. The agent journal keeps plaintext JSON on disk after process exit. Delete a key with `store("progress", undefined)`. Ending access leaves the journal on disk.

### After a lost reply

- The first successful script after worker replacement reports `recovery: {restarted:true,keys}`. Inside a script `await recovery()` returns `{worker,restarted,keys}` before any actions. Reload saved progress, validate file versions, restart searches and get fresh UI references. Check [MCP state](../CATALOG.md#use-inside-pc_code) separately.
- A successful reply confirms the snapshot was written. A lost reply can follow a commit. Check saved progress and job or file state before continuing. A failed script can still have completed inner actions. Never repeat them to recreate a snapshot.

### Storage limits

- Each connection and agent grant has a separate journal. The client session selects a snapshot by digest. Clients without session metadata share one fallback snapshot within that grant. This separates script data only. Jobs, operation ids and MCP servers belong to the grant.
- Pi counts UTF-16 code units. Each serialized JSON value can use up to 262,144 units. Keys and serialized values together can use up to 1,048,576 units per snapshot. Up to 32 nonempty snapshots can coexist per grant. Clear unused keys to free a slot. Only the latest 64 empty snapshots retain restart history.
