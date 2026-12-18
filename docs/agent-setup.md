# Set up tools and skills from the command line

**English** | [한국어](agent-setup.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

This guide is for owners who want a local coding agent to handle Ilson setup in a terminal on the PC, without the web manager. `src/setup.ts` finds skill folders and MCP servers on this PC and checks them. It manages editable local items and separate reviewed copies for sharing. Registration, grants and sign-ins stay with the existing owner commands, so the owner decides how far an agent may go.

**What setup never does:** it never approves connections, registers catalogs, issues grants or signs in. It also never starts a server without `--execute`, and never copies environment values, tokens or login files. Every command prints one JSON object. The exit code is `0` only for `"status":"ok"`.

## Rules for a delegated agent

Give the agent this section along with the task. The owner authorizes a **scope** once, in the request or in a scope file. For example: every eligible server in the `Claude Code` profile with the tools listed for each, the skills `part-check` and `drawing-rules` from `claude`, and whether to register and grant them. Inside that scope the agent runs each step itself and doesn't ask again. Anything outside it goes back to the owner.

| Step | Who decides |
|---|---|
| `--help`, `sources`, `skills list`, `skills review`, `mcp resolve`, `library list` | The agent can always run these. They read files and start nothing. |
| `mcp discover`, `mcp review` and `mcp install` with `--execute` | Only for servers inside the scope. These commands start that program as the Windows user, or connect to that URL. |
| `skills install`, `mcp install` | Inside the scope, the agent installs with the digest of the review it just checked. Otherwise the owner approves the digest. |
| OAuth sign-in | The owner only. The agent reports `oauth-required` and moves on to the next server. |
| `approve`, `catalog.ts register`, `grant add`, `program remove`, `revoke` | The agent runs these only when the scope names the connection, label, agent, folder and duration. Otherwise the owner runs them. |

- Before each install, check the review. The source must be the intended server, the namespace must be right and the entries must be exactly the agreed tools or skills. Then install with the digest from that review.
- Skip and report anything that doesn't match: a new or missing server or tool, `blocked`, `changed`, `source-changed`, or an unexpected program or URL. Never widen the scope on your own.
- After `changed`, review again. Install only if the new review still matches the scope.
- Never open an authorization link, read files under `oauth`, or print environment values.
- Report statuses, labels, namespaces, tool names and digests. Keep connection UUIDs, approval codes and URLs with credentials on the PC.

## From a fresh PC

### Install and start the server

Follow [Install on Windows x64](start.md#install-on-windows-x64), then run the commands below from the installation folder. A portable or web manager installation includes `node.exe`, so the code in this guide uses `$node`. To keep the existing server address, skip `config set`.

```powershell
$ErrorActionPreference = 'Stop'
$node = if (Test-Path .\node.exe) { (Resolve-Path .\node.exe).Path } else { (Get-Command node.exe).Source }
function Invoke-Setup {
  $text = (& $node src/setup.ts @args) -join "`n"
  $result = $text | ConvertFrom-Json
  Add-Member -InputObject $result -NotePropertyName exitCode -NotePropertyValue $LASTEXITCODE -Force
  $result
}
& $node src/cli.ts config set public-url "https://<ilson-host>"
& $node src/cli.ts up
& $node src/cli.ts status --json
```

Confirm `router.live: true` and `stopped: false`. Keep this PowerShell session open; the later blocks reuse `$node` and `Invoke-Setup`.
### Manage items on this PC

Use the data folder shown in **About Ilson**. It defaults to `%USERPROFILE%\.ilson` unless `ILSON_HOME` overrides it. The first listing imports older reviewed copies by name. Run `local migrate` to do this explicitly. Check `skipped` and `failed`. Existing names are preserved.

Create a skill under `skills/<name>/SKILL.md`. Importing copies the reviewed documents. Server definitions live under `mcpServers` in `mcp.json`. Adding or editing a definition starts nothing. Use `--config` for a JSON file containing one server definition. Keep credentials and arbitrary environment values out of it.

Replace `docs` and its URL with an approved target. The last line contacts the server. Run it only with the owner's permission.

```powershell
Invoke-Setup skills installed
Invoke-Setup mcp add --name docs --url https://example.org/mcp
$item = (Invoke-Setup mcp list).items | Where-Object name -eq 'docs'
Invoke-Setup mcp get --name docs --revision $item.revision
Invoke-Setup mcp test --name docs --revision $item.revision --execute
```

Read the latest `name` and `revision` before making changes. Use `--name` and `--revision` with `mcp edit --config <file>`, `mcp enable`, `mcp disable`, `mcp remove`, `skills compare` and `skills remove`. The same pair selects a local server for `mcp discover`, `review` and `install`. Removed skills stay under `skill-state` in the data folder.

With agent policies, enabled local skills and MCP servers sync automatically. The `library` holds reviewed copies for manual grants. Local edits, removal and disabling leave active grants unchanged. Review a replacement and update the connection, or revoke access to stop sharing. After installation check `local.status` and `local.skipped` when present. A reviewed copy can be saved while an existing local item with the same name stays untouched.


### Approve a connection that can use catalogs

A catalog needs a connection that allows `named` or `all` commands. Only the owner approves a connection. The owner matches the code shown on the sign-in page and keeps the code on the PC.

```powershell
& $node src/cli.ts enroll --minutes 5
& $node src/cli.ts approvals
& $node src/cli.ts approve "<code>" --label "work" --folder "<project-folder>" --commands named
& $node src/cli.ts connections --json
```

Find `work` with `activated: true` and `revoked: false`, and copy its `id`. See [Approve a new connection](start.md#approve-a-new-connection) and [Choose access](access.md#choose-access) for the details and other access levels.

## Find sources

```powershell
$found = Invoke-Setup sources
$found.skills | Format-Table id,label,root,count
$found.profiles | Format-Table profile,count,available
$found.mcp | Format-Table profile,label,namespace,transport,target,blocked
$found.issues
```

`sources` lists skill folders and user MCP configurations from four environments. Check `profiles` for each detected environment’s server count (`count`) and how many can be imported (`available`). Use `--profile "<name>"` with one of the names below to filter the MCP results. A `ref` identifies the program and its server settings. Listing starts no servers.

| `profile` | MCP configuration relative to the user home |
|---|---|
| `Codex` | `.codex/config.toml` |
| `Claude Code` | `.claude.json` |
| `Antigravity` | `.gemini/config/mcp_config.json` or `.gemini/antigravity/mcp_config.json` |
| `Pi` | `.pi/agent/mcp.json` |

Ilson imports direct server registrations. It does not expand a gateway into its backing servers, so a detected environment can have zero servers. You can add an MCP URL or command directly in that case.

`blocked` explains why an entry cannot be imported. The reasons are `disabled` for a disabled registration, `credentials` for authentication or environment requirements, `command` for a command that cannot be converted automatically, `unsupported` for other unsupported settings and `unavailable` for a missing executable or folder. Check `issues` for environments whose settings could not be read.

## Install a skill folder

Skill folders run no scripts and start no servers. Choose a source `id` from `sources`, such as `shared`, `claude`, `pi` or `antigravity-cli`, or pass any folder with `--root`. The namespace is how agents find these skills. The label names the library entry and defaults to the source label.

```powershell
$skill = @('--source', 'claude', '--namespace', 'manuals', '--label', 'manuals')
(Invoke-Setup skills list @skill).names
$review = Invoke-Setup skills review @skill --skill part-check --skill drawing-rules
$review | Select-Object status,count,digest
$review.previews
```

`list` also returns `links` for linked folders such as junctions, with their targets. Check each target before selecting it. A link to an unexpected place is outside the scope. The previews show each document, its readable files and MCP hints. Add `--manifest` to include the whole manifest. When the previews show exactly the agreed skills, or the owner approves them, install with the same arguments and the reviewed digest.

```powershell
$installed = Invoke-Setup skills install @skill --skill part-check --skill drawing-rules --digest $review.digest
$installed | Select-Object status,label,file,digest,count
```

`install` reads the folders again and saves a copy only when the result equals `--digest`. If a file changed after review, it returns `changed`. Run the review again and show it to the owner. The installed copy no longer depends on the original folder or link.

## Install one MCP server

Choose exactly one source form. Every form takes the same steps: `discover` lists the tools, `review` pins your selection and `install` saves the reviewed result. Each of those steps starts the server, or connects to the URL, only with `--execute`. Without the flag it returns `execute-required` and starts nothing.

| Source | Arguments |
|---|---|
| A detected server | `--ref <ref>`, optional `--namespace` and `--label` |
| A stdio launch line | `--command "<line>"` or `--command -` from standard input, optional `--namespace`, `--label` and `--summary` |
| A Streamable HTTP endpoint | `--url <url> --namespace <ns>`, optional `--oauth <alias>`, `--label` and `--summary` |

### From a detected server

```powershell
$server = $found.mcp | Where-Object { $_.profile -eq 'Claude Code' -and $_.label -eq 'notes' -and !$_.blocked }
$source = @('--ref', $server.ref, '--namespace', 'notes', '--label', 'notes')
$tools = Invoke-Setup mcp discover @source --execute
$tools.tools | Format-Table name,description
```

The detected server keeps its own launch settings, tool filters and timeout. Its namespace defaults to the detected one. If the profile changed since `sources`, the result is `source-changed`. List the sources again and show the new target to the owner.

### From a command line

Check the line first. `resolve` starts nothing and shows the program, arguments and working folder Ilson would use.

```powershell
Invoke-Setup mcp resolve --command '"C:/Tools/parts/parts-mcp.exe" --stdio'
'"C:/Tools/parts/parts-mcp.exe" --stdio' | & $node src/setup.ts mcp resolve --command -
```

`invalid` means the line couldn't be parsed. `unavailable` means the program is missing. `unsupported` means the line has a form that setup won't copy, such as secrets in arguments. For those, follow [Prepare on the PC](../CATALOG.md#prepare-on-the-pc). Use `--command -` to keep the line out of the process list and shell history. Then use the same line for `discover`, `review` and `install`.

### From a URL

```powershell
$source = @('--url', 'https://mcp.example.org/mcp', '--namespace', 'notes', '--oauth', 'notes')
Invoke-Setup mcp discover @source --execute
```

Use HTTPS, or loopback HTTP on `127.0.0.1` or `[::1]`. A URL with credentials, a query or a fragment is `invalid`. Omit `--oauth` for a public server. For API-key headers, follow [Streamable HTTP and OAuth](../CATALOG.md#streamable-http-and-oauth).

### OAuth sign-in is the owner's decision

When the server uses OAuth and the PC has no saved sign-in for that address and alias, `discover`, `review` and `install` return `oauth-required` and the `login` command. Setup never signs in. The agent passes the command to the owner and continues with other work. The owner decides whether to trust the provider and which account to use, then runs the command and opens the link in their own browser.

```powershell
& $node src/worker/mcp-oauth.ts status https://mcp.example.org/mcp notes
& $node src/worker/mcp-oauth.ts login https://mcp.example.org/mcp notes
```

The sign-in is saved under the Ilson data folder, protected for the current Windows user. All grants to this catalog use that account. To remove the local sign-in, the owner runs `logout`. Revoke provider-side access with the provider.

### Review and install

Select tools by name with `--tool`, or with `--selection` and a JSON file. A selection file is an array of tool names, and can also hold [restricted tools](../CATALOG.md#restrict-an-individual-tool).

```powershell
$review = Invoke-Setup mcp review @source --tool search --tool read-note --execute
$review | Select-Object status,label,namespace,count,digest
$review.servers | ConvertTo-Json -Depth 6
```

`servers` shows the launch settings and the selected entries. Add `--manifest` for the whole manifest with every tool definition. Check the program or URL, the namespace and the entries. If they match the authorized scope, install with this digest. Otherwise show the review to the owner.

```powershell
$installed = Invoke-Setup mcp install @source --tool search --tool read-note --execute --digest $review.digest
$installed | Select-Object status,label,file,digest,count
```

`install` discovers and reviews again in the same process and saves only when the new digest equals `--digest`. Otherwise it returns `changed` without the new digest. Every catalog uses an isolated home.

## Import several servers from one profile

Write the authorized scope to `scope.json`. List the agreed tools for each server label, or use `"all"` for every tool that server lists. `"servers":"all"` covers every eligible server in the profile with all of its tools. Use it only when the owner asked for exactly that.

```json
{"profile":"Claude Code","servers":{"notes":["search","read-note"],"parts":"all"}}
```

The loop handles one server at a time. It starts only servers inside the scope, checks each review against the agreed tools and installs with the digest it just checked. Every other case is skipped with a reason. A server already in the library under the same label is skipped, so you can run the loop again after the owner signs in.

```powershell
$scope = Get-Content -LiteralPath scope.json -Raw | ConvertFrom-Json
$existing = @((Invoke-Setup library list).items | ForEach-Object { $_.label })
$report = @(foreach ($server in (Invoke-Setup sources --profile $scope.profile).mcp) {
  $row = [ordered]@{ label = $server.label; target = $server.target; status = ''; digest = $null; login = $null }
  $agreed = if ($scope.servers -eq 'all') { 'all' } else { $scope.servers.($server.label) }
  $source = @('--ref', $server.ref)
  if (!$agreed) { $row.status = 'not-in-scope' }
  elseif ($server.blocked) { $row.status = $server.blocked }
  elseif ($existing -contains $server.label) { $row.status = 'already-installed' }
  else {
    $found = Invoke-Setup mcp discover @source --execute
    $names = @($found.tools | ForEach-Object { $_.name })
    $wanted = if ($agreed -eq 'all') { $names } else { @($agreed) }
    if ($found.status -ne 'ok') { $row.status = $found.status; $row.login = $found.login }
    elseif (@($wanted | Where-Object { $names -notcontains $_ }).Count) { $row.status = 'tools-missing' }
    else {
      $picks = @($wanted | ForEach-Object { '--tool', $_ })
      $review = Invoke-Setup mcp review @source @picks --execute
      $entries = @($review.servers | ForEach-Object { $_.entries })
      if ($review.status -ne 'ok') { $row.status = $review.status }
      elseif (Compare-Object $entries $wanted) { $row.status = 'review-mismatch' }
      else {
        $done = Invoke-Setup mcp install @source @picks --execute --digest $review.digest
        $row.status = $done.status; $row.digest = $done.digest
      }
    }
  }
  [pscustomobject]$row
})
$report | Format-Table label,status,digest,login
```

Rows with `ok` are installed. Report the rest to the owner. These include `not-in-scope` and blocked servers, `oauth-required` with its `login` command, and `tools-missing` when an agreed tool isn't listed. They also include `review-mismatch` when the review selected other tools, and `changed` or `source-changed` when the profile changed during the run. A `ref` pins the exact program and settings, so a changed profile stops that server instead of starting something new. If the owner wants to approve each digest, stop after `review` and install only the rows the owner accepts.

## Register, grant and verify

This section applies only to manual grants. A manual agent gets only the library copies the owner registered and granted to it.

```powershell
$library = Invoke-Setup library list
$library.items | Format-Table id,label,kind,count,inUse,created
$item = $library.items | Where-Object { $_.id -eq '<library-id>' }
$connection = '<connection-uuid>'
& $node src/cli.ts connections --json
& $node src/catalog.ts register $connection $item.label $item.file $item.digest
& $node src/cli.ts grant add $connection "<agent-id>" --folder "<project-folder>" --hours 1 --catalog $item.label
& $node src/cli.ts grants --connection $connection --agent "<agent-id>" --json
& $node src/cli.ts inventory --json
```

Before registering, check that `ceiling.programs` in `connections --json` has no `catalog-<label>` entry yet. Replacing a program can retire grants that depend on it. In the grant, check the agent, root, expiry, `commands: "named"` and the catalog in `programs`. The agent then makes the [first call](../CATALOG.md#first-call) inside `pc_code`. To end access, follow [Retire a temporary catalog](../CATALOG.md#retire-a-temporary-catalog). Remove a library entry only when nothing uses it.

```powershell
Invoke-Setup library remove --id $item.id --digest $item.digest
```

## Keep secrets out

- Setup output omits environment values, sign-in files and raw profile contents. Error results never repeat the command line or file contents.
- Don't put tokens or keys in a command line, namespace, label or summary. Use `--command -` so the line stays out of the process list.
- An API key stays in a Windows environment variable, and a catalog stores only the variable's name. An OAuth sign-in stays in the Ilson data folder.
- When sharing results, share statuses, digests, labels and tool names. Leave out connection UUIDs, approval codes, `state.db`, the `oauth` folder and job logs.

## Status reference

| Status | Meaning and next step |
|---|---|
| `ok` | Done. For `install`, the result includes `file`, `digest` and `count`. |
| `usage` | Missing or conflicting arguments. Read `--help`. |
| `execute-required` | Nothing started. Repeat with `--execute` once the owner names this server. |
| `oauth-required` | The owner decides and signs in with the returned `login` command. |
| `changed`, `skills-changed` | The source changed after review. Review again. |
| `source-changed` | The detected server or folder changed. List the sources again. |
| `disabled`, `unsupported`, `unavailable` | The detected server can't be imported as it is. |
| `invalid`, `invalid-list`, `invalid-skills` | A namespace, label, URL, selection or tool list was rejected. |
| `empty-folder`, `skills-limit` | No SKILL.md folders, or files beyond the size limits. |
| `in-use`, `stale` | The library entry is registered, or the entry changed. |
| `uninitialized` | The server home is new. Start the server once. |
| `failed` | The server didn't start or answer. Run the program yourself to check it. |
