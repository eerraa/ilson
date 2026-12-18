# Ilson Manager

**English** | [한국어](README.ko.md)

In Ilson 0.0.9, `Ilson.exe` opens a local control panel in your default browser. Closing it leaves the server and CLI running independently. The desktop manager sections below cover earlier releases.

[Web manager](#web-manager) · [Desktop first run](#first-run) · [Agent grants](#agent-grants-tab) · [MCP](#prepare-an-mcp-catalog) · [Skills](#prepare-a-skill-catalog) · [Activity](#activity)

## Portable ZIP

Extract the full ZIP marked `portable` to a short path only you can modify. Launch `Ilson.exe` to open the [web manager](#web-manager) in your default browser. No installer, elevation, separate Node.js or .NET is needed. Startup at sign-in is opt-in.

- **User data** defaults to `%USERPROFILE%\.ilson`. It contains server settings in `config.json`, connections and grants in `state.db`, reviewed skill copies and MCP configuration in `library`, Windows user-encrypted MCP logins in `oauth`, and task history and isolated per-agent state in `agents`. `ILSON_HOME` overrides the location. Check the data folder on Server.
- **Sign in** again to the MCP services you need. The app does not import older separate login files or copy external programs and API key environment variables.
- **Update** after finishing work, shutting down the server and ending the manager session. Replace the entire program folder at the same path. If you move it, review catalog bindings and named program paths.
- **Remove** by turning off any startup registration, shutting down the server, ending the manager session and deleting the program folder. This keeps your data. For a full reset, stop every copy and separately delete only the dedicated Ilson data folder. Keep unrelated files in shared locations. Revoke external authorizations at the provider.

## Installation

To build the web manager, use Windows x64 Node.js 24.18.0, Rust and the Windows SDK resource compiler. Complete the [server build and offline install preparation](../docs/build.md) and choose a new folder.

```powershell
node install.mjs --to "<ILSON_APP>" --manager
Set-Location -LiteralPath "<ILSON_APP>"
.\Ilson.exe --check
.\Ilson.exe
```

`--manager` includes `node.exe` and the web assets. The target PC needs no separate Node or .NET installation. Installation and `--check` leave the server and login settings alone. Use the same bundled `.\node.exe` for CLI commands. When moving from an older installation, check the startup and catalog executable paths.

The web manager prefers `127.0.0.1:24025` on every launch. If that port is busy, restricted by Windows or configured for the Ilson MCP server, Windows assigns a free port for this session. The launcher opens the active address in your browser. Forward public HTTPS traffic only to the MCP server port (default `24026`). Keep the initial link private because it grants control of the session. Reopen the launcher after ending the session or when it expires. Polling pauses after 10 minutes without input. Sessions end 30 minutes after the last management request or 8 hours after opening. Ending the session leaves the work server running.

To check the web package from the source root, run the following commands. They use temporary homes, synthetic connections and a local MCP test server. The packaging check also builds the launcher and starts and shuts down an isolated work server.

```powershell
node --test test/web-manager.test.ts
node manager/tests/package.mjs
```

## Standalone setup

The development build of `Ilson-Setup.exe` checks the current user’s `%LOCALAPPDATA%\Programs\Ilson` folder. After installation, choose to open Ilson and finish setup in your default browser. Use `Ilson.exe` in that folder afterwards. Approving a host connection and signing in to an external MCP service are independent. Installation starts neither.

Run setup again to update, repair or remove, depending on the version. Shut down the work server and end manager sessions first. Before removal, turn off server startup at sign-in. Setup keeps settings, grants and credentials in their separate locations. It does not overwrite an existing ZIP installation or a folder containing additional files. To migrate from the ZIP:

1. In the previous installation, review each connection’s catalogs and grants. Keep the approved files. Finish active work, edit grants to exclude the catalogs being moved, then unregister those catalogs. Edit grants if you want to keep agent IDs. Retired IDs cannot be reused.
2. Turn off the old startup entries and close the old server and manager. Open the manager from the new installation and start the server there. **Running the manager and server from different folders can leave tools undiscoverable even after registration.** Catalogs bind to the exact Node executable and bridge paths.
3. Review and register the catalogs in the new manager and grant them only to the intended agents. Verify agent discovery before optionally enabling server startup at sign-in. An in-place setup update keeps the same paths and does not need this migration.

## Web manager

- The manager defaults to 24025. The local MCP server defaults to 24026 and keeps any saved port, including 8795. To switch, finish work, shut down the server, and review **Settings → Forwarding port**. Update the external tunnel or proxy target to match before restarting. A busy forwarding port stops startup so the public route cannot silently change.
- In **MCP servers**, paste an HTTPS URL or launch command. Programs such as `node`, `npx` and `uvx` must be available on this PC. Quote paths with spaces. Running `npx` or `uvx` may download packages. Verify the source, version and working directory. Keep secrets out of commands.
- In **MCP servers → Import**, select a detected environment from Codex, Claude Code, Antigravity and Pi. Ilson lists direct server registrations. If your environment only points to a gateway, add the server by URL or command. Listing starts no servers. Sign in separately in Ilson.
- In **Skills**, pick a detected folder or browse for a parent folder. Ilson also checks the shared folder `%USERPROFILE%\.agents\skills`. Check resolved link destinations before selecting them. Reimport to update the installed copy.
- To delegate setup, share the [agent setup guide](../docs/agent-setup.md). Run `.\node.exe src/setup.ts sources` from the portable folder to list sources.

1. On **Settings**, review and save the public HTTPS address. Set up HTTPS forwarding to the local server separately. On **Overview**, start the server and use **Accept a connection** to open a five-minute window. Approve the code shown by the client after reviewing the work folder and access. Specifying a folder is optional. The default selection is **Full access · Never ask**. Skip approval for existing connections.
2. In **Connections and access → Agent policy → Turn on policy… or Edit policy…**, choose work folders, execution permissions and approvals. Review discovered AGENTS.md files under **Connections and access → Project instructions**. **Full access** covers local NTFS drives. Commands run as the current Windows user and can reach outside work folders. Policy mode pauses manual agents and their catalog grants. Manage those under **Advanced**. See the [access guide](../docs/access.md).
3. Manage individual items under **Skills** and **MCP servers**. The data folder holds editable skills in `skills` and server settings in `mcp.json`. First access imports earlier reviewed items without overwriting existing names. Refresh after adding a skill folder by hand.
4. **Existing and new connections using agent policies follow enabled skills, MCP servers and the harness on this PC.** Use Skills and MCP servers for individual switches and Settings for the harness. Under **Connections and access → Per-connection settings…**, exclude specific items or turn off a group. Excluding items still includes future additions. Reset there to follow all global settings again.
5. For external MCP OAuth, use **MCP servers** or the HTTP MCP wizard. Check the address and account alias, then approve in the browser. You can check status, sign in again, cancel or sign out. Signing out deletes only the local login. Revoke the provider’s approval separately in your account. The CLI uses the same account. Run `.\node.exe src/worker/mcp-oauth.ts login <url> <alias>` in the install folder. Replace `login` with `status`, `reauthenticate` or `logout` as needed.
6. Use **Activity** to check each agent’s calls and running tasks. **End session** closes the manager session only. Use **Shut down server** to stop the work server.

In **Connections and access**, choose **Delete…** beside the connection name or **Delete connection…** in its details. Check the name and key before confirming. Deletion ends sign-in and access and removes connection data and dedicated task records. If tasks are running, records are cleaned up after the workers exit. Project files, including files in automatically created work folders, global settings, skills, MCP and other connections are preserved. Connections ended in older versions can be deleted from the same list.

**About Ilson** shows the version, program and data folders, and how to update, move, remove or back up Ilson.

Use the refresh button in the manager or F5 to update the data. Reloading the page itself clears the session, so reopen the launcher. The web manager has no tray icon or automatic recovery by the manager. You can configure the server to start at sign-in separately.

## Legacy desktop manager

The PC needs the .NET 8 Desktop Runtime for Windows x64 and Node.js 24 or later. If you use the release ZIP, check its hash against SHA256SUMS.txt, extract the whole archive into a new folder and run Ilson.exe in it. Then continue with [First run](#first-run).

To install from source, finish the [server build and offline install preparation](../docs/build.md) in the ilson source root and install the .NET 8 SDK. Give a new absolute path.

```powershell
$env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false'
$env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
node install.mjs --to "<ILSON_APP>" --desktop-manager
```

The default install leaves out the app. With the option, the same install step builds the app and adds Ilson.exe, Ilson.dll, Ilson.deps.json, Ilson.runtimeconfig.json, MANAGER.md and MANAGER.ko.md to the installation root. It never writes into an existing folder. Installing does not start the server or change Windows startup settings.

The app uses `src/cli.ts` and `src/activity.ts` next to its executable. It looks for Node first as node.exe in the same folder, then in the nodejs folder under Windows Program Files. To use another Node, create `ilson.manager.local.json` in the installation folder yourself and give an absolute path as below. This setting takes precedence over the automatic search. Use the same Node executable as the server. With a different path some catalogs can be classified as regular programs.

```json
{"Node":"C:/Program Files/nodejs/node.exe"}
```

Install in a folder that only users who trust the app and the server can modify. Personal settings are not part of the release. Do not put secrets or account information in them.

## First run

1. In **Server → Public address…** enter the public HTTPS address. For example, if the real address is `https://ilson.example.org/mcp`, enter only `https://ilson.example.org`. In **Review address** check the MCP address and the local forwarding port, agree and press **Save address**. Set up HTTPS forwarding between the public address and the local port on this PC separately.
2. Close the window and choose **Start server**. The first start fixes the public address for this ilson home. A missing address, a settings error or a mismatch with the fixed address prevents the start, and the button shows why. To restore the address, shut down the server, stop accepting connections and enter the original address.
3. In **Access → Accept a connection…** review and confirm **Accept for 5 minutes…**. Register the **MCP address** shown in the window in the client and sign in. Keep the sign-in page open. Closing the window keeps the acceptance time running. Confirming **Stop accepting · deny n pending requests…** in the meantime denies every pending request.
4. Press **F5** in the window on the PC. The requester chooses the client name, so do not approve on the name alone. Enter the code from your own sign-in page and a new connection name. Open **Change the default work folder (optional)** to choose a location. Leaving it blank creates a dedicated folder on approval. In **Manual** mode, leaving it blank creates a connection with no agent or file access. Never send the code in a chat.
5. After sign-in, **Full access** runs commands as your Windows user without asking again. File tools use verified local NTFS drives. Select **Workspace** or **Read only** to limit access. For individual manual grants only, select **Manual → Named programs only**.
6. In **Review approval** compare the redirect host and request time of the code you entered, the actual folders and the file and command limits, then press **Approve connection**. Approving one request denies the other pending requests and stops accepting. **Deny request…** applies only to the one request you select in the table. If a request or folder changes after the review, refresh and review again.
7. Finish signing in, close the window and press **F5**. Agent policy is ready to use. For manual mode, add an agent with **Advanced → New grant…**. Register the skills and MCP tools you need, then grant them to an agent.

The public address and folders under review are shown on the PC screen. Do not put secrets in names. The pending list shows only the redirect host. It does not show the sign-in code, the redirect path or query, or the raw connection ID. Going **Back** from the review or refreshing the list means entering the code again.

## Screens and shared rules

- The top tabs are **Server**, **Access** and **Activity**. Move between them with **Ctrl+1/2/3** or **Ctrl+Tab**, and read the current screen again with **F5**. The bottom line shows the last update time or **Update failed**, and errors start with “Error:”.
- Every change has a separate **review** and **apply**. The review says “Nothing has been applied yet.”, and the apply button works only after you select the check box. If anything changes after the review, nothing is changed and you are asked to review again.
- Main actions use the accent button and actions that cannot be undone use a red button. A red button sits apart at the right end and does not run on **Enter**. A confirmation window puts the focus on **Cancel** and closes with **Esc**.
- Put the mouse or keyboard focus on a button you cannot use to see why (for example “Manage agents with masked names in the CLI.”).
- Windows open within 90% of the work area with a minimum height of 560 or less. At 1366×768 and at 125% and 150% scaling the button row stays on the screen.

## Display language

The app is shown in Korean when the Windows display language is Korean, and in English for every other language. Choose **System default**, **English** or **한국어** in the **Language** list at the top of the window to switch at once. The change applies to the current screen, the status bar and the tray menu together, and every window opened afterwards uses the same language. The server is not restarted or queried again, and what you are typing and running tasks stay as they are.

- The choice is saved only in `%LOCALAPPDATA%\Ilson\manager-preferences.json` for the current Windows user and is kept for the next run. It does not change the installation folder, the server or CLI settings, the Windows startup settings or `ilson.manager.local.json`. The release does not contain this file.
- **System default** follows the Windows display language again.
- If the settings file cannot be read, the app starts with the system default and says so in the status bar. The next time you choose a language, the old file is kept as `.damaged` and a new one is saved. If saving fails, the chosen language applies only until the app closes.
- Server records, connection and catalog names, paths, agent IDs, tool names and values you typed are not translated. The output of the CLI and the eight ilson MCP tools is the same whatever the language setting.

## Server and tray

- **Start server** and **Shut down server…** share one button position. Shutting down runs after a confirmation window shows the number of worker processes and the effect, and it stops running tasks on every connection. Grants and connections stay.
- **Block requests…** keeps the server on, refuses new calls on every connection and ends running tasks. The block survives a server restart and is lifted with **Accept requests again**.
- **Recent server records** updates up to 100 entries every 20 seconds while the window is active. Check the agent, tool, result and duration, and narrow the list to server events or errors.
- Closing the window leaves the app in the tray and does not change the server state. A notice appears once, the first time you close it. Open the window again with **Open Ilson Manager** in the tray or with the executable. **Exit the manager (the server keeps running)** ends only the app. To stop the server use **Shut down server…**.
- **Start the server at sign-in** uses the `Ilson Server` entry that the CLI manages. **Run the manager in the tray at sign-in** is a separate `Ilson Manager` entry that runs `Ilson.exe --tray` with the window hidden. Changes take effect at the next sign-in. For **turned off in Windows** check **Windows startup apps**, and for **conflicting entry** check the previous installation path.
- **Agent harness → Self-verification prompt** is one setting for the whole server and is on by default. While it is on, the `pc_code` tool description that agents receive in the tool list (`tools/list`) ends with a short self-verification prompt: check the result directly, follow any assigned checks, and report evidence and gaps. It is an instruction to the agent only. It runs no automatic checks, does not change reasoning effort, and leaves access, tools and running tasks unchanged.
- The check box shows the **saved setting**, read through the installed CLI at startup and on each refresh. The box stays editable whatever the running server reports, and the manager never reports the prompt as applied. When the server is running, a current CLI also reports whether that run confirmed it serves the prompt. If it has not, a warning appears under the check box: **The running server has not confirmed support for this setting. Update Ilson, then restart the server.** This can also be a server started before the confirmation existed, so it does not mean the server certainly lacks support. A stopped server, or a CLI that does not report it, shows no warning and no claim. A server that supports the setting reads it for each new tool list. A server started before an update applies it only after a restart, and a stopped server applies it once it starts. Clients may need to refresh their tools or reconnect before a change shows. After a save the status bar says the setting was saved and when a server picks it up: from the next tool list for a running server that confirmed support, possibly only after an update and restart for one that has not. While it saves, the window does not refresh, so an older status cannot replace the result. If saving fails, the error is shown and the saved value is shown again. When the installed CLI does not report the setting, the check box is disabled, marked **not supported by the installed Ilson**, and never shown as on. The CLI uses `harness on --json` and `harness off --json`.
- **Recover the server automatically (this session)** in the tray is on each time the app starts. If the existing background supervisor disappears, the app checks that it is the run it observed and tries to recover after 1.5 seconds. After repeated failures it waits up to 60 seconds. A shutdown you started, foreground sessions and replaying work are excluded. If the supervisor and the app exit together, check the server yourself.

## Activity

The top lists the commands (`pc_exec`) and scripts (`pc_code`) running now. The history below can be narrowed by any mix of connection key, agent, tool, type and result. Agents with the same name are told apart by connection key. Filters apply only to the history. **View activity** on an agent grant opens this screen filtered to that connection and agent. It reads every 5 seconds while the window is active and at once on **F5**. The server reflects task state about once a second.

- **Direct call** and **Inner call** are the responses to outside tool requests and to tools requested inside a script. **Access denied** also includes `withheld`, which may still change. Hover over a row for the full display name and the result code.
- **Task result** is recorded when a command or script ends. A command can still fail or time out after a successful `pc_exec` call. Match the call and the result by task number. Querying an existing task again or retrying the same request can leave several call records. A successful command means exit code 0.
- **Stop task…** asks to stop only the one task shown in the confirmation window. You cannot ask again while a stop is pending. The task can finish first, so check the final result. Stopping a script does not stop commands it already started; stop those separately. Changes already made cannot be undone. Agent grants and other tasks stay.
- The view checks up to 100 recently modified files in the agent logs. It shows up to 500 calls from the last 100 lines within the last 64 KiB of each file. Missed reads add up damaged records, unreadable files and lost-log notices. Requests missing from older logs are not restored. The server keeps running tasks and up to 500 recently ended tasks in its local state database. This screen does not keep a full audit history.
- Call arguments, scripts, command lines, paths, output and raw connection IDs are not shown. Registered MCP and skill names appear in task results only when they match a verified manifest and can be shown. Names that match a sensitive pattern are shown as the base tool name. A result that cannot be confirmed because the server and worker exited unexpectedly is **Unknown**.

When switching from an earlier version, update the server and the app together. An older server cannot show or stop running tasks. Records from before the update may lack the task number and final result.

## Access

A masked agent shows ‘—’ as its name. Its folder and running task count are not shown, and it is left out of the per-folder counts. Manage this agent's grants in the CLI.

Choose a connection on the left to see **Scope (upper limit)** and **Actually granted** separately at the top right. The scope is only the most this connection can grant and lets nothing run by itself. Actually granted counts agents in use and how many of them can write, use named programs or run all commands. Identical names are told apart by status and connection key. Inactive entries can include approval records not yet cleaned up.

The connection list comes from `inventory --json` and contains no paths. Choosing a connection reads this PC's owner-only response (`connection-management inspect details`), which gives folder paths, each agent's folder, catalog and program names, running tasks and end reasons from the same snapshot. If that response cannot be read, only the list information is shown and the error is reported. Some names are masked with ‘—’. Reading does not test folder access, open manifests or run servers.

### Agent grants tab

- Switch between **By agent** and **By folder**. The folder view lists, for each allowed folder, the agents using that folder (with subfolders). A folder without grants shows “No grants”, and grants left outside the scope are listed separately. Choosing a folder without grants and pressing **New grant for this folder…** opens a grant with that folder filled in.
- The status is **In use**, **Expired (can be reset)**, **Blocked** or **Ended**. Ended IDs are hidden by default and appear with their end reason under **Show ended IDs (n hidden)**.
- **Allowed** names the rights in order of risk: Read-only → Read and write → n named programs → All commands. Named programs and MCP tools can write outside the work folder or talk to outside services even when file access is read-only.
- Choosing a row shows, right below, the folder (with subfolders), what the agent may do, catalog and program names, expiry and time left, and running tasks. The actions for that agent sit in the same place: **Change grant…**, **Reset time…**, **View activity**, and the red **Retire…** at the right end.

### New grant and Change grant

**New grant…** sets, in one window, agent ID → folder → allowed actions → period. Each grant applies to one agent ID and one folder on one connection, and covers the chosen folder and every folder below it.

- **Agent ID** shows whether the ID is available while you type. For an ID already used it suggests the next one, such as `reader-2`. It takes 1 to 40 lowercase letters, digits and hyphens, and a retired ID cannot be used again on the same connection.
- **Folder** is one folder from the allowed list, or one folder below an allowed folder chosen with **Choose a subfolder…**. Nothing is chosen by default. Choosing several folders is refused with a suggestion to choose a common parent or to split the IDs. The app stops a folder outside the scope first and suggests **Add to scope…**.
- **Add a folder outside the scope…** reviews the connection scope change separately in the same window. It applies only after you check the folder to add and “0 grants will end”, select the check box and press **Add to scope**, and the folder is selected as soon as it applies. This change stays separate from the grant and does not widen other agents' grants. A change that affects other grants cannot be made this way; use the **Scope** tab.
- **Allowed** is a preset: **Read-only** (up to 1 year), **Read and write** (up to 72 hours), **Named programs** (up to 72 hours, choose at least one catalog or program, file writing optional) and **All commands** (up to 72 hours, includes file writing, separate confirmation). Commands are off by default for a new grant. **Grant to an agent…** starts with **Named programs** and the selected catalog. Check the selection again if the catalog or scope changes. A preset the connection limit does not allow is disabled with the reason.
- **Period** is 1 hour, 8 hours, 12 hours, 24 hours, 72 hours, 30 days, 1 year or Custom. Choosing writing or commands shortens a period over 72 hours to 72 hours and says so. A custom value over the limit is left unchanged and the reason is shown. 0.25 hours is 15 minutes.
- **Review grant** shows the target, folder, allowed actions, catalog tools and skills and the expected expiry, with “What changes / What does not change / How to undo / What the remote agent must do”. It also tells you if the server is off or requests are blocked. On the finished page **Copy ID** copies the ID to give to the remote agent.
- Closing a window with input you have not reviewed asks whether to discard it.

**Change grant…** suggests a new ID. Compare the old and new grants side by side and check where access widens (▲) or narrows (▼). Applying retires the old ID and issues the new grant in one transaction. If validation or saving fails, the replacement is cancelled. Running tasks on the old ID may stop. The remote agent must use the new ID. Other agents and the connection scope stay unchanged.

For a madang room worker, ask the local lead to arrange the replacement before applying. Room key bindings and assignments do not transfer. Use **Reset time…** if only the expiry needs to change.

### Reset time and Retire

- **Reset time…** keeps the same ID and rights and counts the expiry again from when it applies. **Review period** compares the old expiry with the reviewed one and warns in bold when the time left gets shorter. Worker processes and running tasks are not stopped. A grant that has only expired can be reset while its folder, connection limit, programs and records are valid. To change what a grant allows use **Change grant…**.
- **Retire…** reviews right away when it opens. With the number of running tasks the server confirmed, it shows “new calls are refused, running tasks may stop, changed files are not restored, this ID cannot be reused, other agents, the scope and registrations stay”. The red **Retire grant** button turns on only after you select the check box. The focus is on **Cancel**.

When you retire or replace a grant, review again if the server reports new tasks for that agent, restarts or loses or regains access to task information. A task finishing alone does not block retirement. The list updates periodically, so even a task missing from the list may stop. If adding or replacing a grant times out, the app checks the recorded state. If the outcome is unknown, choose **Check again** or close the dialog and press **F5** before considering a retry. For a replacement, confirm that the old ID has ended and the new ID has exactly the folder and rights you reviewed. Check masked IDs or program names with the CLI.

### Scope tab

1. Open **Edit scope…**. Each current folder shows “with subfolders” and the number of agents using it. Add top-level folders with **Browse folders…** or by typing a path, and choose folders in the list and press **Remove from list**. Files and folders on disk are not deleted.
2. Set the file writing and command limits, and in **Review changes** check the folders kept, added and removed, the agents per folder, the grants that will end and the tasks that will stop. Keeping a parent folder keeps its subfolders allowed. Widening the scope does not widen existing agents' grants. Registered catalogs and programs stay.
3. Grants outside the new scope end for good, expired grants included. Their IDs cannot be reused or reset on the same connection. In that case the apply button becomes the red **Change scope · end n grants**, and ending grants and allowing all commands each need an extra agreement. Removing every folder keeps the connection, but no agent grant can be made until a folder is added again.

**Back** keeps your edits and cancels the agreements. **F5** while editing reloads the saved scope. If an existing folder at the same path was replaced, first remove that path and apply, then add the new folder. The “Which action do I need?” table below the tab sums up the differences between Retire, Change grant, Reset time, Edit scope, Revoke connection, Stop task and Block requests.

### Connection info and Revoke connection

**Connection info…** shows the name given by the client, the allowed folder paths (with subfolders), the file and command limits, catalog and program names, agent grants and running tasks. Use it on a private screen. For an active connection, enter a new name in **Rename…**, check it with **Review name** and confirm with **Rename**. The connection key, sign-in, agent grants and running tasks stay. If the CLI or automation used the old name, use the new one. This window has no revoke action.

**Revoke connection…** is in the danger zone below the **Scope** tab. The window opens straight on the revoke review and shows the number of grants that will end and the running tasks. Selecting the check box turns on the red **Revoke connection · end n grants**. Applying deletes the sign-in tokens and ends every agent grant. An inactive connection can no longer finish signing in. If the server is off or the running list cannot be read, **Run state unknown** is shown and you can still revoke. **F5** reviews again and cancels the earlier agreement. A revoked connection can only be viewed. Other connections, catalog files and task records stay. To end just one agent, use **Retire…**.

### Tools tab

These instructions apply to **Advanced → Catalogs** in manual mode. Skip this procedure when using agent policies. The order is ① prepare (make a file) → ② register (add it to this connection) → ③ grant to an agent. Registering alone lets no agent use anything. The list switches between registered catalogs and regular programs and shows only agents with grants in use. An entry that was never granted after registering, or has only expired or ended grants, shows “Not granted”. ilson keeps its eight outside MCP tools. The local tools and skills of approved catalogs are found inside pc_code. Preparing and registering work only on an active connection whose command limit is named programs or all commands.

## Prepare an MCP catalog

Press **Tools → Prepare MCP catalog…**. Choose stdio, Streamable HTTP or the local AppSandbox. The wizard prepares one manifest. Registering, granting to agents and retiring are not done in this window.

For HTTP, enter a trusted endpoint, select authentication and confirm the connection. For OAuth use **Sign in via browser…** and an Ilson account alias. See [HTTP and OAuth](../CATALOG.md#streamable-http-and-oauth). For stdio, follow these steps.

1. Enter a new catalog name, a namespace and a description of its purpose. Choose the .exe to run and the work folder, and enter the arguments one per line. For a Node server, choose node.exe and give the absolute script path as the first argument. Do not add quotes even if a path has spaces. Do not enter remote MCP addresses, secrets or the profile path of an existing agent.
2. **Run server and list tools** shows the file to run again in a confirmation window. **Run server** checks the connection and duplicate names and then really runs the server with the current Windows user's rights. The server can change files or talk to outside services. After the list arrives, the process and temporary home are cleaned up. Going back to the settings and running again checks again.
3. Check only the tools you need. If allowing every input of a chosen tool is a problem, turn on **Allow only the given input** and enter a JSON object and a description. For example `{"label":"demo"}` allows no other input. Fixed input is visible to the agent. Input is checked against the declarations received, without calling the tool.
4. In **Review manifest text** check the paths, arguments, server declarations and chosen scope. Review the text on a private screen. After selecting the check box, save it as a new JSON file in a personal folder that agents cannot change. Existing files are never overwritten. The target and duplicate names are checked again before saving and the SHA-256 after saving. The hash covers only the manifest.

The wizard does not import or change the MCP settings or sign-ins of Codex or Claude Code. While preparing stdio, the server's home, app data and temporary folder environment variables point to a temporary home. The manifest records `isolatedHome: true`, so later calls after separate registration and granting use an ilson home per agent, manifest and namespace. The same Windows user's rights apply, and a separate home is not OS isolation. The server can use absolute paths or shared work folders directly, so choose trusted executables and a dedicated work folder.

## Prepare a skill catalog

Press **Tools → Prepare skill catalog…**. Put only the documents you want to give ilson in a separate folder. The wizard does not look for Codex or Claude Code skills or change their settings.

1. Choose a new catalog name and namespace and the parent folder of the skills. For example, with `manuals/assembly/SKILL.md` choose `manuals`. Only folders right below it that contain a regular `SKILL.md` file are listed. Hidden names, sensitive names, skill names with spaces, links and similar entries are left out.
2. Check the skill names. Nothing is chosen by default. **Review documents and shared scope** reads the body and the shared files of the chosen skills and computes their SHA-256. It does not run scripts or MCP servers.
3. In the review check **Shared files**, **SKILL.md text** and **Whole manifest** for each skill. The file list shows the names of allowed files under `references`, `scripts` and `assets`. With a later grant the agent can read UTF-8 text. MCP dependencies in `agents/openai.yaml` only name the tools and grant no use.
4. After confirming the review, save a new JSON file outside the skills parent folder. The connection, duplicate names, the texts, the file list and change information are checked again before saving. If a change is found, go back and review again. Check the SHA-256 of the saved file. Registering and changing agent grants are not done here.

The review shows document text and local paths, so work on a private screen. Check the documents and files for secrets yourself. A format 2 manifest stores the description, source identity, dependency names, the shared list and the SHA-256 of each file. **Files added later are not visible and files whose content changed cannot be read.** No copies are kept, so keep the approved originals. To leave out single files, build a separate folder for sharing. The wizard checks up to 4,096 entries in the parent folder and handles at once up to 1,024 skills, 4 MiB each for review data and the manifest, 16 MiB for one shared file and 64 MiB in total.

Format 1 skills and skills prepared with the CLI read their file lists again on each call. To use the new fixed form, update the server and the manager together, prepare a new file in **Prepare skill catalog…** or **Prepare revision…** and swap it in with **Register revision…**. Older servers refuse format 2.

## Register, revise and unregister catalogs

Each action has its own button on the **Tools** tab. On the finished page of a preparation window, **Register this file…** opens the register window with the name, path and hash filled in. The register window does not run servers or change agent grants.

1. **Register catalog…** needs a name, the reviewed JSON file and the SHA-256 confirmed in the preparation window. Keep the file in a personal folder agents cannot change. The manager can register a single MCP server with its own home or one format 2 skill bundle. Use the existing CLI for mixed catalogs. After registering, **Grant to an agent…** opens a new grant with that catalog already chosen.
2. Choose a catalog in the list, make a new file with the same name in **Prepare revision…** (MCP or skill) and point the same name to it with **Register revision…**. Do not overwrite the existing file. If the original's hash cannot be checked, the revision is blocked.
3. The red **Unregister…** removes only this connection's registration. Manifest and skill files stay. If the existing file cannot be checked, you can still remove the registration after reading the notice that it cannot be compared.
4. In **Review changes** check the connection, the catalog name, the old hash and the entries added, changed, kept and removed. Only the kind of changed setting is shown, so check the run path, arguments, input values and the like in the text of the preparation window. Nothing is saved until you select the check box and press **Register**, **Register revision** or **Unregister**. If the connection, registration or file changes, review again.

Any open or expired grant referencing the catalog blocks **Register revision** and **Unregister**, even if you cannot currently reset its expiry. Check all dependent grants before retiring any ID. The list can show ‘Not granted’ for expired grants. Replacing or removing a program directly in the CLI can end related grants.

## Moving from the combined app

1. Keep the old app and its settings. Keep the same ilson home, installation path and Node, and follow the ilson upgrade steps. The old combined settings need not be copied to the new app.
2. Leave automatic recovery to one app only. Before switching, turn off automatic recovery in the combined app or exit it from the tray. Unchecking recovery applies only to that run. When you check both apps together, turn one off each time they start again.
3. In the new app check the server status, activity, grants and recovery state. Keep the existing server sign-in entry. If the new manager should start at sign-in, turn off the old manager's entry and register only the new app's tray entry. Before moving the old installation path, follow the [sign-in instructions](../docs/operations.md#start-at-sign-in).
4. If something goes wrong, remove the new app's tray entry, end it with **Exit the manager**, and go back to the previous installation and settings. Server settings and grants need not be made again.

## Development checks

Run these in the source root. The first command builds only the app. The inventory and wizard checks use a synthetic database in a temporary home. The MCP check lists a synthetic stdio server. The skill check uses synthetic documents and files. Both wizards check saved files without registering or changing grants. The lifecycle mode really starts and shuts down the server on a separate loopback port, checks sign-in settings only with a test registry key and temporary folders, and turns the self-verification prompt setting off and on in the temporary home, including a simulated failed save, an older CLI and a running server that has or has not confirmed support. Add an installation folder after any check mode to test with that installation's CLI.

```powershell
$env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false'
$env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
dotnet build manager/Ilson.csproj
node manager/tests/check.mjs --first-run
node manager/tests/check.mjs --connections
node manager/tests/check.mjs --scope
node manager/tests/check.mjs --revoke
node --test test/engine/connection-management.test.ts test/engine/scope.test.ts test/engine/grant-management.test.ts test/manager-text.test.mjs
node manager/tests/check.mjs --inventory-only
node manager/tests/check.mjs --wizard
node manager/tests/check.mjs --skills
node manager/tests/check.mjs --manage
node manager/tests/check.mjs --grants
node manager/tests/check.mjs --activity
node --test test/engine/task-monitor.test.ts test/engine/activity.test.ts
node manager/tests/check.mjs --lifecycle
node manager/tests/check.mjs --language
node manager/tests/package.mjs --desktop-manager
```

`--first-run` checks, in an empty temporary home, reviewing and saving the address, starting and shutting down the server on a separate loopback port, accepting and no longer accepting new connections, and a mismatch with the fixed address. `--connections` uses three synthetic requests to check denying and approving, ending the remaining requests, the inactive state before sign-in and that existing grants are kept.

`--scope` changes the folders and command limit of a temporary connection and checks the affected grants and tasks, cancelled agreements and that registered programs are kept. `--revoke` checks renaming and cancelling and revokes one synthetic connection to check that only its tokens and grants change. The connection management runtime check also confirms, on a separate loopback server, that tasks stop and other connections keep working.

`--manage` registers, revises and unregisters a synthetic catalog in a temporary database and checks that every grant and existing registration is kept. `--grants` checks, on a temporary connection, granting to a synthetic agent, blocking several folders and folders outside the scope, adding to the scope in the same flow, resetting time, atomic grant changes (new ID) including races, and retiring, and confirms that only the one reviewed folder was added to the scope and existing grants were kept. `--inventory-only` checks the by-agent and by-folder views, details on selection, reasons for disabled actions and moving to View activity. `test/manager-text.test.mjs` statically checks the two-language string tables for missing entries and access keys, retired terms, the role of danger buttons, minimum window heights and matching versions. `--language` uses a temporary settings file to check language selection (Korean only on Korean Windows), saving, restoring, damaged files, failed saves and the live switch, and opens every window and dialog at its minimum size in English and Korean to confirm that no text is cut off. The other check modes force the Korean display. The last command uses the build and cache needed for an offline install. It checks the temporary installation and its CLI, and with a simulated first instance in place it checks how the real executable behaves when started again. If a standalone manager is already running, it stops at the restart check to avoid a conflict.
