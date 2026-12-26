# Ilson Manager

**English** | [한국어](README.ko.md)

In Ilson 0.1.4, `Ilson.exe` opens a local control panel in your default browser. Closing it leaves the server and CLI running independently.

[Portable ZIP](#portable-zip) · [Installation](#installation) · [Standalone setup](#standalone-setup) · [Web manager](#web-manager) · [Manual grants](#manual-grants)

## Portable ZIP

Extract the full ZIP marked `portable` to a short path only you can modify. Launch `Ilson.exe` to open the [web manager](#web-manager) in your default browser. No installer, elevation, separate Node.js or .NET is needed. Startup at sign-in is opt-in.

- **User data** defaults to `%USERPROFILE%\.ilson`. It contains server settings in `config.json`, connections and grants in `state.db`, reviewed skill copies and MCP configuration in `library`, Windows user-encrypted MCP logins in `oauth`, and task history and isolated per-agent state in `agents`. `ILSON_HOME` overrides the location. Find it under **About Ilson → Data folder**.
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

- The manager defaults to 24025. The local MCP server defaults to 24026 and keeps any saved port, including 8795. To switch, finish work, shut down the server, and review **Settings → Local forwarding port → Change…**. Update the external tunnel or proxy target to match before restarting. A busy forwarding port stops startup so the public route cannot silently change.
- In **MCP servers**, paste an HTTPS URL or launch command. Programs such as `node`, `npx` and `uvx` must be available on this PC. Quote paths with spaces. Running `npx` or `uvx` may download packages. Verify the source, version and working directory. Keep secrets out of commands.
- In **MCP servers → Import**, select a detected environment from Codex, Claude Code, Antigravity and Pi. Ilson lists direct server registrations. If your environment only points to a gateway, add the server by URL or command. Listing starts no servers. Sign in separately in Ilson.
- In **Skills**, pick a detected folder or browse for a parent folder. Ilson also checks the shared folder `%USERPROFILE%\.agents\skills`. Check resolved link destinations before selecting them. Reimport to update the installed copy.
- To delegate setup, share the [agent setup guide](../docs/agent-setup.md). Run `.\node.exe src/setup.ts sources` from the portable folder to list sources.

1. On **Settings**, review and save the public HTTPS address. Set up HTTPS forwarding to the local server separately. On **Overview**, start the server and use **Accept a connection** to open a five-minute window. Approve the code shown by the client after reviewing the work folder and access. Specifying a folder is optional. The default selection is **Full access · Never ask**. Skip approval for existing connections.
2. In **Connections and access → Agent policy → Turn on policy… or Edit policy…**, choose work folders, execution permissions and approvals. Review discovered AGENTS.md files under **Connections and access → Project instructions**. **Full access** covers local NTFS drives. Commands run as the current Windows user and can reach outside work folders. Policy mode pauses manual agents and their catalog grants. Manage those under **Advanced**. See the [access guide](../docs/access.md).
3. Manage individual items under **Skills** and **MCP servers**. The data folder holds editable skills in `skills` and server settings in `mcp.json`. First access imports earlier reviewed items without overwriting existing names. Refresh after adding a skill folder by hand.
4. **Existing and new connections using agent policies follow enabled skills, MCP servers and the harness on this PC.** Use Skills and MCP servers for individual switches and **Settings → Guidance sent to agents (harness)** for the harness and its guide. Under **Connections and access → Per-connection settings…**, exclude specific items or turn off a group. **See what it receives…** shows the exact text a connection receives. Excluding items still includes future additions. Reset there to follow all global settings again.
5. For external MCP OAuth, use **MCP servers** or the HTTP MCP wizard. Check the address and account alias, then approve in the browser. You can check status, sign in again, cancel or sign out. Signing out deletes only the local login. Revoke the provider’s approval separately in your account. The CLI uses the same account. Run `.\node.exe src/worker/mcp-oauth.ts login <url> <alias>` in the install folder. Replace `login` with `status`, `reauthenticate` or `logout` as needed.
6. Use **Activity** to check each agent’s calls and running tasks. **End session** closes the manager session only. Use **Shut down server** to stop the work server.

In **Connections and access**, choose **Delete…** beside the connection name or **Delete connection…** in its details. Check the name and key before confirming. Deletion ends sign-in and access and removes connection data and dedicated task records. If tasks are running, records are cleaned up after the workers exit. Project files, including files in automatically created work folders, global settings, skills, MCP and other connections are preserved. Connections ended in older versions can be deleted from the same list.

**About Ilson** shows the version, program and data folders, and how to update, move, remove or back up Ilson.

Use the refresh button in the manager or F5 to update the data. Reloading the page itself clears the session, so reopen the launcher. The web manager has no tray icon or automatic recovery by the manager. You can configure the server to start at sign-in separately.

## Manual grants

These actions are under **Connections and access → Advanced · manual grants**. Agent policies do not need them. Every change is reviewed first and applied separately.

- **Edit…** changes the folder and access under the same agent ID. The agent's runtime starts fresh and running tasks may stop. **Reset time…** keeps the ID and access and sets only a new expiry, without stopping tasks.
- **Retire…** ends one agent's grant for good. Its ID cannot be reused on that connection. Changed files are not restored.
- **Edit folders and access…** changes the most a connection can grant. Widening it does not widen existing grants. Grants outside a narrower scope end for good, including expired ones.
- For a Madang room agent, ask the local lead before retiring or replacing its grant. Room keys and assignments do not transfer to a new ID.

[Access guide](../docs/access.md) · [Catalogs](../CATALOG.md)
