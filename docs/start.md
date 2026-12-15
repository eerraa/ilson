# Your first read-only connection

**English** | [한국어](start.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

By the end of this guide, an agent will have read `hello.txt` and you will have confirmed that it can no longer read it. Allow 15 minutes of access to a new demo folder. Use either the manager or PowerShell.

## Install on Windows x64

1. Install [Node.js 24 or later](https://nodejs.org/en/download). For the Windows manager also install the [.NET 8 Desktop Runtime for x64](https://dotnet.microsoft.com/en-us/download/dotnet/8.0).
2. Download the [ZIP](https://github.com/eerraa/ilson/releases/download/v0.0.3/Ilson-0.0.3-windows-x64.zip) and [SHA256SUMS.txt](https://github.com/eerraa/ilson/releases/download/v0.0.3/SHA256SUMS.txt). Run the following command in the download folder.

```powershell
Get-FileHash .\Ilson-0.0.3-windows-x64.zip -Algorithm SHA256
```

If the hash matches, extract the whole ZIP to a new folder only trusted users can modify. Open PowerShell there. Look for `src/cli.ts`, `node_modules`, `bin/launcher.exe` and `bin/logon.exe`. Extraction leaves the server and startup settings alone.

**Before starting the server**, arrange a stable public HTTPS address that forwards to the local router (default `http://127.0.0.1:8795`). You provide the address and forwarding. On the PC use the origin alone, such as `https://<ilson-host>`. Use `https://<ilson-host>/mcp` in the connector. Keep the original address on an existing installation.

## Make a test folder

Keep this PowerShell window open. Use a new folder separate from the installation and your projects. If you already have an approved connection, create `$demo` under an allowed root, use a fresh agent ID throughout and skip connection approval. Keep approval codes, logs and local settings private.

```powershell
$demo = Join-Path $env:LOCALAPPDATA ("ilson-demo-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo -ErrorAction Stop
Set-Content -LiteralPath (Join-Path $demo 'hello.txt') -Value 'ilson-ready' -Encoding ascii
Set-Content -LiteralPath (Join-Path $demo 'second.txt') -Value 'ready' -Encoding ascii
$demo
```

## Option A · Windows manager

1. Open `Ilson.exe`. Follow [First run](../manager/README.md#first-run) to start the server and approve the connection. Use the printed `$demo` path. Keep writing and commands off.
2. In **Access → New grant…**, choose the same folder and read-only access. Under **Period → Custom**, enter `0.25` hours (15 minutes). Use `reader7` as the agent ID. Review and confirm.
3. Skip the CLI steps. Continue to [the first read](#read-one-file).

## Option B · PowerShell

### Start the server

For an existing server, skip `config set`.

```powershell
node src/cli.ts config set public-url "https://<ilson-host>"
node src/cli.ts up
node src/cli.ts status --json
```

Confirm `router.live: true` and `stopped: false`. These check local readiness. Completing sign-in below checks that the client can reach the public address.

### Approve a new connection

1. Run `node src/cli.ts enroll --minutes 5`. In your intended account add a remote MCP connector named **ilson** with URL `https://<ilson-host>/mcp`. Start sign-in and keep the approval page open. The default redirect hosts are `chatgpt.com` and `claude.ai`.
2. Run `node src/cli.ts approvals` on the PC. Match the code on the page and check the redirect. Keep the code on the PC. To abandon setup, run `node src/cli.ts enroll close`.
3. Approve only that request. Use a fresh connection label. The example permits read-only grants under the new folder. Approval closes enrollment.

```powershell
node src/cli.ts approve "<code>" --label "ilson-demo" --folder "$demo"
```

After sign-in completes, run `node src/cli.ts connections --json`. Find `ilson-demo` with `activated: true` and `revoked: false`. Use its UUID below.

### Grant read-only access

Replace `<uuid>` with the UUID of the connection you just approved. This gives `reader7` read-only access to the demo folder for 15 minutes.

```powershell
$connection = '<uuid>'
node src/cli.ts grant add $connection reader7 --folder "$demo" --hours 0.25
node src/cli.ts grants --json
```

Check the connection, agent, root and expiry. Expect `commands: "none"`, `programs: []`, `write: false` and `ended: false`.

## Verify access

### Read one file

In the connected conversation, enable ilson and ask “Call ilson **pc_read** once with these arguments and report the line you read.” Paste only the JSON. The agent ID selects the grant and the path is relative to its root.

```json
{"agent":"reader7","path":"hello.txt"}
```

Expect **ilson-ready**. On the PC, run `node src/activity.ts` and look for a row with `agent: "reader7"`, `event: "pc_read"` and `result: "ok"`. If the tool is missing, check the account and connector selection. If access is denied, check the agent ID, grant expiry and server pause state.

Optional — before ending access, [compare two test runs](agent.md#compare-test-runs) or [summarize both files](agent.md#summarize-two-files).

### End access

Collect your results first. In the manager select `reader7` and choose **Retire…**. For the CLI, use the same PowerShell session.

```powershell
node src/cli.ts grant end $connection reader7
node src/cli.ts grants --json
```

In the CLI, confirm `ended: true` and `reason: "ended by owner"`. In either workflow repeat the `pc_read` request. Expect `denied`. You cannot reuse that ID on this connection.

The connection remains. **Only for a dedicated demo connection**, verify the label and revoke it in **Scope → Revoke connection…** or run `node src/cli.ts revoke $connection` and confirm `revoked: true` in `connections --json`. Then remove the demo folder.
