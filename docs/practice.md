# Practise with read-only access

**English** | [한국어](practice.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

By the end of this guide, an agent will have read `hello.txt` and you will have confirmed that it can no longer read it. Allow 15 minutes of access to a new demo folder. Use either the manager or PowerShell.

First [install Ilson](start.md) and prepare its public address. Run the commands in PowerShell in the installation folder, the one with `Ilson.exe` and `.\node.exe`. For a CLI-only source installation use `node` instead of `.\node.exe`.

## Make a test folder

Keep this PowerShell window open. Use a new folder separate from the installation and your projects. Reuse an existing connection only if it uses manual grants and already allows the demo location. In that case, set `$demo` below its allowed root, use a fresh agent ID everywhere and skip approval. If your connection uses an agent policy, leave it unchanged and use a separate manual connection for this exercise. Keep approval codes, logs and local settings private.

```powershell
$demo = Join-Path $env:LOCALAPPDATA ("ilson-demo-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo -ErrorAction Stop
Set-Content -LiteralPath (Join-Path $demo 'hello.txt') -Value 'ilson-ready' -Encoding ascii
Set-Content -LiteralPath (Join-Path $demo 'second.txt') -Value 'ready' -Encoding ascii
$demo
```

## Option A · Web manager

1. Open `Ilson.exe` and start the server in the [web manager](../manager/README.md#web-manager). If you need a new connection, follow the [ChatGPT steps](start.md#7-add-it-to-chatgpt) or pair your MCP client. At approval, select **Manual**, choose only `$demo` and leave writing and commands off.
2. In **Connections and access**, select the manual connection, open **Advanced · manual grants → New grant…** and choose the same folder and read-only access. Under **Period → Custom**, enter `0.25` hours (15 minutes). Use `reader7` as the agent ID. Review and confirm.
3. Skip the CLI steps. Continue to [the first read](#read-one-file).

## Option B · PowerShell

### Start the server

For an existing server, skip `config set`.

```powershell
.\node.exe src/cli.ts config set public-url "https://<ilson-host>"
.\node.exe src/cli.ts up
.\node.exe src/cli.ts status --json
```

Confirm `router.live: true` and `stopped: false`. These check local readiness. Completing sign-in below checks that the client can reach the public address.

If it does not start, see [If the server does not start](start.md#if-the-server-does-not-start).

### Approve a new connection

1. Run `.\node.exe src/cli.ts enroll --minutes 5`. In your intended account add a remote MCP connector named **ilson** with URL `https://<ilson-host>/mcp`. Start sign-in and keep the page with the number open. The default redirect hosts are `chatgpt.com` and `claude.ai`.
2. Run `.\node.exe src/cli.ts approvals` on the PC. Find the entry with the number shown on the page, check its `redirect` and copy its `request`. To abandon setup, run `.\node.exe src/cli.ts enroll close`.
3. Approve only that request. Use a fresh connection label. The example permits read-only grants under the new folder. Approval closes enrollment.

```powershell
.\node.exe src/cli.ts approve "<request>" --label "ilson-demo" --folder "$demo"
```

After sign-in completes, run `.\node.exe src/cli.ts connections --json`. Find `ilson-demo` with `activated: true` and `revoked: false`. Use its UUID below.

### Grant read-only access

Replace `<uuid>` with the UUID of the connection you just approved. This gives `reader7` read-only access to the demo folder for 15 minutes.

```powershell
$connection = '<uuid>'
.\node.exe src/cli.ts grant add $connection reader7 --folder "$demo" --hours 0.25
.\node.exe src/cli.ts grants --json
```

Check the connection, agent, root and expiry. Expect `commands: "none"`, `programs: []`, `write: false` and `ended: false`.

## Verify access

### Read one file

In the connected conversation, enable ilson and ask “Call ilson **pc_read** once with these arguments and report the line you read.” Paste only the JSON. The agent ID selects the grant and the path is relative to its root.

```json
{"agent":"reader7","path":"hello.txt"}
```

Expect **ilson-ready**. On the PC, run `.\node.exe src/activity.ts` and look for a row with `agent: "reader7"`, `event: "pc_read"` and `result: "ok"`. If the tool is missing, check the account and connector selection. If access is denied, check the agent ID, grant expiry and server pause state.

Optional — before ending access, [compare two test runs](agent.md#compare-test-runs) or [summarize both files](agent.md#summarize-two-files).

### End access

Collect your results first. In the manager select `reader7` and choose **Retire…**. For the CLI, use the same PowerShell session.

```powershell
.\node.exe src/cli.ts grant end $connection reader7
.\node.exe src/cli.ts grants --json
```

In the CLI, confirm `ended: true` and `reason: "ended by owner"`. In either workflow repeat the `pc_read` request. Expect `denied`. You cannot reuse that ID on this connection.

The connection remains. **Only for a dedicated demo connection**, check the name and key under **Connections and access** and choose **Delete…**. This is permanent. The demo folder remains on disk. Remove it separately when you no longer need it.
