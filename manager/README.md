# Ilson Manager

**English** | [한국어](README.ko.md)

In Ilson 0.1.15, `Ilson.exe` opens a local control panel in your default browser. It remembers that browser, so a bookmark opens it from then on. Closing it leaves the server and CLI running independently.

[Portable ZIP](#portable-zip) · [Installation](#installation) · [Standalone setup](#standalone-setup) · [Web manager](#web-manager) · [Manual grants](#manual-grants)

## Portable ZIP

Extract the full ZIP marked `portable` to a short path only you can modify. Launch `Ilson.exe` to open the [web manager](#web-manager) in your default browser. No installer, elevation, separate Node.js or .NET is needed. Startup at sign-in is opt-in.

- **User data** defaults to `%USERPROFILE%\.ilson`. It contains server settings in `config.json`, connections and grants in `state.db`, reviewed skill copies and MCP configuration in `library`, Windows user-encrypted MCP logins in `oauth`, and task history and isolated per-agent state in `agents`. `ILSON_HOME` overrides the location. Find it under **About Ilson → Data folder**. If the data folder is inside the program folder, move it out and point `ILSON_HOME` to its new place before you replace or delete the program.
- **Sign in** again to the MCP services you need. The app does not import older separate login files or copy external programs and API key environment variables.
- **Update** after finishing work, shutting down the server and pressing **Quit manager**, which then appears at the top. Replace the entire program folder at the same path. If you move it, review catalog bindings and named program paths.
- **Remove** by turning off any startup registration, shutting down the server, quitting the manager and deleting the program folder. This keeps your data. For a full reset, stop every copy and separately delete only the dedicated Ilson data folder. Keep unrelated files in shared locations. Revoke external authorizations at the provider. If Ilson is public through Tailscale Funnel, first click **Settings → Public address → Stop being public…**: it removes Ilson’s own entry only and leaves Tailscale and other programs’ entries alone. Turn off another tunnel you opened only for Ilson yourself.

## Installation

To build the web manager, use Windows x64 Node.js 24.18.0, Rust and the Windows SDK resource compiler. Complete the [server build and offline install preparation](../docs/build.md) and choose a new folder.

```powershell
node install.mjs --to "<ILSON_APP>" --manager
Set-Location -LiteralPath "<ILSON_APP>"
.\Ilson.exe --check
.\Ilson.exe
```

`--manager` includes `node.exe` and the web assets. The target PC needs no separate Node or .NET installation. Installation and `--check` leave the server and login settings alone. `.\Ilson.exe --connect [name]` opens the **New connection** window directly. Use the same bundled `.\node.exe` for CLI commands. When moving from an older installation, check the startup and catalog executable paths.

**Open it from a bookmark.** A browser that `Ilson.exe` opened once is remembered for 30 days from its last use. Until then a bookmark of `http://127.0.0.1:24025` opens the manager while the background server runs. A browser that is new here, another Windows account and another PC cannot open it. **Settings → Manager → Forget all** also ends every other open tab at once, and `Ilson.exe` has to open the manager again. The private key cannot leave the browser. `browsers.json` in the data folder holds public keys only.

**How long it runs.** The manager starts with the background server and stays while that server runs. After you shut the server down, a manager nobody uses closes soon, and one in use closes 30 minutes after its last request. A foreground server from `start` brings no manager. Polling pauses after 10 minutes without input.

**Port.** If the manager is already running, `Ilson.exe` opens it in a new tab. A new one prefers `127.0.0.1:24025`. If that port is busy, restricted by Windows or configured for the Ilson MCP server, it uses a free port this time. The bookmark does not work then, so use `Ilson.exe`. Forward public HTTPS traffic only to the MCP server port (default `24026`). The link that `Ilson.exe` opens works once.

To check the web package from the source root, run the following commands. They use temporary homes, synthetic connections and a local MCP test server. The packaging check also builds the launcher and starts and shuts down an isolated work server.

```powershell
node --test test/web-manager.test.ts
node manager/tests/package.mjs
```

## Standalone setup

The development build of `Ilson-Setup.exe` checks the current user’s `%LOCALAPPDATA%\Programs\Ilson` folder. After installation, choose to open Ilson and finish setup in your default browser. Use `Ilson.exe` in that folder afterwards. Approving a host connection and signing in to an external MCP service are independent. Installation starts neither.

Run setup again to update, repair or remove, depending on the version. Shut down the work server and press **Quit manager** first. Before removal, turn off server startup at sign-in. Setup keeps settings, grants and credentials in their separate locations. It does not overwrite an existing ZIP installation or a folder containing additional files. To migrate from the ZIP:

1. In the previous installation, review each connection’s catalogs and grants. Keep the approved files. Finish active work, edit grants to exclude the catalogs being moved, then unregister those catalogs. Edit grants if you want to keep agent IDs. Retired IDs cannot be reused.
2. Turn off the old startup entries and close the old server and manager. Open the manager from the new installation and start the server there. **Running the manager and server from different folders can leave tools undiscoverable even after registration.** Catalogs bind to the exact Node executable and bridge paths.
3. Review and register the catalogs in the new manager and grant them only to the intended agents. Verify agent discovery before optionally enabling server startup at sign-in. An in-place setup update keeps the same paths and does not need this migration.

## Web manager

- The manager defaults to 24025. The local MCP server defaults to 24026 and keeps any saved port, including 8795. To switch, finish work, shut down the server, and review **Settings → Local forwarding port → Change…**. With Tailscale Funnel, the window then offers to use the new port. Update another tunnel or proxy yourself before restarting. A busy forwarding port stops startup so the public route cannot silently change.
- In **MCP servers**, paste an HTTPS URL or launch command. Programs such as `node`, `npx` and `uvx` must be available on this PC. Quote paths with spaces. Running `npx` or `uvx` may download packages. Verify the source, version and working directory. Keep secrets out of commands.
- **On a company network:** When Ilson connects to an MCP server, it also trusts the certificates that Windows trusts, including one with which the company reads HTTPS. A proxy or network that asks for a sign-in has to be dealt with first. **Test…** on the server says what is in the way.
- In **MCP servers → Import**, select a detected environment from Codex, Claude Code, Antigravity and Pi. Ilson lists direct server registrations. If your environment only points to a gateway, add the server by URL or command. Listing starts no servers. Sign in separately in Ilson.
- In **Skills**, pick a detected folder or browse for a parent folder. Ilson also checks the shared folder `%USERPROFILE%\.agents\skills`. Check resolved link destinations before selecting them. When an original changes after the import, **Update…** shows next to its source in the list. Press it, or **Update all…** below the list, to review which files change and replace the copy. Nothing is replaced by itself. A copy you edited in Ilson is marked **Edited on this PC**, and overwriting those edits needs its own consent.
- To delegate setup, share the [agent setup guide](../docs/agent-setup.md). Run `.\node.exe src/setup.ts sources` from the portable folder to list sources.

1. On **Settings → Public address**, choose how to connect. **Tailscale Funnel (recommended)** needs no domain: the window checks Tailscale, says the one thing that is missing, publishes Ilson on port 443 after your consent and suggests the address to save. It never touches another program’s entry and stops if port 443 is in use. For **Cloudflare Tunnel (advanced)** or **My own HTTPS address**, set up the forwarding yourself and enter the address. See [About Tailscale Funnel](../docs/start.md#about-tailscale-funnel). After saving the address, press **Start the server and connect ChatGPT**, or later **New connection** on **Overview**. Ilson then accepts requests for five minutes. It refuses requests before that and says so on **Overview**. If the number in the window is the one on the sign-in page, check the access and press **Allow**. **Full access** is selected the first time, and your last choice after that. A work folder is optional. Existing connections need no new approval.
2. In **Connections and access → Agent policy → Turn on policy… or Edit policy…**, choose work folders, execution permissions and approvals. AGENTS.md files of the folders worked in are sent without asking. Leave single files out under **Connections and access → Instructions sent**. **Full access** covers local NTFS drives. Commands run as the current Windows user and can reach outside work folders. Policy mode pauses manual agents and their catalog grants. Manage those under **Advanced**. See the [access guide](../docs/access.md).
3. Manage individual items under **Skills** and **MCP servers**. The data folder holds editable skills in `skills` and server settings in `mcp.json`. First access imports earlier reviewed items without overwriting existing names. Refresh after adding a skill folder by hand.
4. Connections with an agent policy follow the skills, MCP servers and harness that are on here. Switch single items under **Skills** and **MCP servers**, and the harness and its guide under **Settings → Guidance sent to agents (harness)**. Make exceptions for one connection under **Connections and access → Per-connection settings…** ([how they work](../docs/access.md#agent-policy-per-connection)). **See what it receives…** shows the exact text a connection receives. Open a skill or server to see which connections leave it out.
5. For external MCP OAuth, use **MCP servers** or the HTTP MCP wizard. Check the address and account alias, then approve in the browser. You can check status, sign in again, cancel or sign out. Signing out deletes only the local login. Revoke the provider’s approval separately in your account. The CLI uses the same account. Run `.\node.exe src/worker/mcp-oauth.ts login <url> <alias>` in the install folder. Replace `login` with `status`, `reauthenticate` or `logout` as needed.
6. Use **Activity** to check each agent’s calls and running tasks. Where Madang is installed, **Go to Madang** at the top opens its settings. Use **Shut down server** to stop the work server. While it is stopped, **Quit manager** appears at the top. Press it before you update or move Ilson: every program of the Ilson folder has then ended.

To delete a connection, choose **Delete…** beside its name in **Connections and access**. [What goes and what stays](../docs/access.md#expiry-and-replacement).

**About Ilson** shows the version, program and data folders, and how to update, move, remove or back up Ilson.

Use the refresh button in the manager or F5 to update the data. What you are changing in an open window stays. It also stays when the connection to the manager is lost: run `Ilson.exe` in the Ilson folder, then go on and save. What could not be read is named at the bottom of the screen, and what was read before stays on show. There is no tray icon. You can configure the server to start at sign-in separately.

## Manual grants

These actions are under **Connections and access → Advanced · manual grants**. Agent policies do not need them. Every change is reviewed first and applied separately.

- **Edit…** changes the folder and access under the same agent ID. The agent's runtime starts fresh and running tasks may stop. **Reset time…** keeps the ID and access and sets only a new expiry, without stopping tasks.
- **Retire…** ends one agent's grant for good. Its ID cannot be reused on that connection. Changed files are not restored.
- **Edit folders and access…** changes the most a connection can grant. Widening it does not widen existing grants. Grants outside a narrower scope end for good, including expired ones.
- For a Madang room agent, ask the local lead before retiring or replacing its grant. Room keys and assignments do not transfer to a new ID.

[Access guide](../docs/access.md) · [Catalogs](../CATALOG.md)
