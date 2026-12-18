# Your first read-only connection

**English** | [한국어](start.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

By the end of this guide, an agent will have read `hello.txt` and you will have confirmed that it can no longer read it. Allow 15 minutes of access to a new demo folder. Use either the manager or PowerShell.

## Install on Windows x64

Download the [ZIP](https://github.com/eerraa/ilson/releases/download/v0.0.8/Ilson-0.0.8-portable-windows-x64.zip) and [SHA256SUMS.txt](https://github.com/eerraa/ilson/releases/download/v0.0.8/SHA256SUMS.txt). Run the following command in the download folder.

```powershell
Get-FileHash .\Ilson-0.0.8-portable-windows-x64.zip -Algorithm SHA256
```

When the hash matches, extract the entire ZIP into a new folder only you can modify. Open `Ilson.exe` or use the bundled `.\node.exe` for CLI commands from the same folder. See the [portable guide](../manager/README.md#portable-zip) for updates.

**Before starting the server**, arrange a stable public HTTPS address that forwards to the local router (default `http://127.0.0.1:24026`). You provide the address and forwarding. On the PC use the origin alone, such as `https://<ilson-host>`. Use `https://<ilson-host>/mcp` in the connector. Keep the original address on an existing installation.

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

1. Open `Ilson.exe`. Follow [Web manager](../manager/README.md#web-manager) to start the server and approve the connection. For this 15-minute example, select **Manual** instead of the default full access. Use the printed `$demo` path. Keep writing and commands off.
2. In **Access → Advanced → New grant…**, choose the same folder and read-only access. Under **Period → Custom**, enter `0.25` hours (15 minutes). Use `reader7` as the agent ID. Review and confirm.
3. Skip the CLI steps. Continue to [the first read](#read-one-file).

### Connect Ilson in ChatGPT on the web

If this account already has the Ilson plugin, type `@` in a new chat and select it.

1. In Ilson **Overview**, check that the server is running and copy the **MCP address**. It starts with `https://` and ends in `/mcp`. The manager's `127.0.0.1` address works only on this PC.
2. In [ChatGPT Plugins](https://chatgpt.com/plugins), select **+ → Add custom MCP server**. Name it `ilson`, paste the address into **Server URL** and choose **OAuth**. If asked, choose dynamic client registration (DCR). Leave static client credentials blank.
3. Just before creating the plugin, confirm **Overview → Accept a connection… → Accept for 5 minutes…** in Ilson. In ChatGPT, review and acknowledge the risk warning and select **Create as a plugin**. Keep the sign-in page open.
4. Enter the code from that page only in **Accept a connection** on the PC. Check that the request time matches your sign-in and the redirect host is `chatgpt.com`. Name the connection and choose a policy. The folder is optional. Unless you choose Manual, leaving it blank creates a dedicated work folder on approval. Select **Review approval → Approve connection**. For the example above, choose **Manual**, select only `$demo` and leave writes and commands off.
5. Finish signing in, review the tools and install the plugin in ChatGPT. The default **Full access** needs no further grant. For the manual example, grant access under **Connections and access → Advanced** as above. Select `@ilson` in a new chat and [read one file](#read-one-file).

**Existing and new connections using agent policies follow enabled skills, MCP servers and the harness on this PC.** Use Skills and MCP servers for individual switches and Settings for the harness. Under **Connections and access → Per-connection settings…**, exclude specific items or turn off a group. Excluding items still includes future additions. Reset there to follow all global settings again.

On the older interface, start in **Settings → Apps → Create**. If creation is unavailable, check [OpenAI's account and workspace permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). If the five minutes expire, accept connections again on the PC before retrying in ChatGPT.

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

The connection remains. **Only for a dedicated demo connection**, verify the label and revoke it in **Connections and access → Disconnect…** or run `node src/cli.ts revoke $connection` and confirm `revoked: true` in `connections --json`. Then remove the demo folder.
