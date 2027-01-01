# Choose what an agent can do

**English** | [한국어](access.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

**The manager preselects full access with no approval prompts for new connections.** After that it preselects your last choice. Compare the number and allow the connection to start work. Existing connections keep their permissions. Only manual mode requires individual agent grants. Run the CLI examples from the installed folder; with the portable ZIP, use `.\node.exe` in place of `node`.

<picture><source media="(prefers-color-scheme: dark)" srcset="../research/images/manager-en-dark.webp"><img src="../research/images/manager-en-light.webp" alt="The Ilson manager listing a running task and the latest calls of two agents"></picture>

## Agent policy per connection

Under **Connections and access**, select an active connection and open **Agent policy**. Leave the folder blank during pairing to create a dedicated folder under `%USERPROFILE%\Ilson\Workspaces` on approval. Manual pairing without folders creates no agent or file access. Choose at least one folder when turning on a policy for an existing manual connection. The first folder is the base for relative paths. Refresh the client’s tool list to omit the agent ID. Use local absolute paths such as `D:\Projects\app\README.md` for other folders.

- A connection that uses the harness gets the `AGENTS.md` files that apply where the agent works, together with its results and without asking you. Ilson looks in every folder from the top of the repository or work folder down to the work location and sends the top file first. Each version goes along once per session, and again when the file changes. Files beyond the repository or work folder, in drive roots, links and files over 32 KiB are left out. Under **Instructions sent** you can read each file and press **Do not send**. That choice stays when the file changes, and the agent is told not to follow the file. A **Tools only** connection is sent no instructions. Instructions change no file permissions and run no hooks.
- **Execution permissions** select read only, workspace write or full access. Full access covers local NTFS drives verified at review and apply time. File tools still exclude protected folders. Commands run as the current Windows user without automatic elevation or a Windows sandbox. They can access other folders and the network.
- **Approvals** determine how to handle exceptions. Because Ilson cannot confine arbitrary commands, workspace mode requires approval for each command or denies it.

| Setting | Inside work folders | Outside access and commands |
|---|---|---|
| Ask when needed | Allow within mode, ask for writes in read only | Ask unless full access |
| Always ask | Allow reads, ask for changes | Ask even with full access |
| Never ask | Allow within mode only | Deny unless full access |

Review exact arguments under **Approval requests**. The Overview, the menu and the connection list show how many requests wait. Approval permits one identical retry by the same session within five minutes of the request. It does not run anything by itself. Pending arguments are stored temporarily in the local state database. Keep secrets out of requests. Requests above 32 KiB or beyond 24 live entries per connection are refused.

Policy mode suspends manual agents and their catalog grants. Disabling it restores any still-valid manual permissions. Review them before turning off full access. Changing a policy may interrupt work and starts a fresh approval queue and operation history.

If a task record is damaged, for example by a power cut, the connection list shows **Task record damaged** and every call of that connection is refused. Press **Start a new record…** in its policy and apply. Files and the policy stay as they are.

**Existing and new connections using agent policies follow enabled skills, MCP servers and the harness on this PC.** Use Skills and MCP servers for individual switches and Settings for the harness. Under **Connections and access → Per-connection settings…**, exclude specific items or turn off a group. Excluding items still includes future additions. Reset there to follow all global settings again. Inspect the next `pc_code` invocation with `listGroups()` and `findTools()`. Listing groups starts no server. Reading a skill or invoking an MCP tool follows the command approval rules. The client tool list needs no refresh after you change skills, MCP servers or the harness: a worker with an older list gets the change with its first result. Exclusions affect the tools Ilson offers. Full-access commands still run with Windows user privileges. Manual grants use only their explicitly assigned copies.

## Manual grants in the manager

In **Connections and access**, select a connection. Enter a folder or use **Choose folder…**. Include the trailing backslash for a whole local NTFS drive such as `D:\`. Ilson file tools exclude protected folders including the installation and server data.

- **Persistent file access…** creates a dedicated agent that can read and write under one folder without running commands. Use **Edit…** to move it or **Stop access…** to retire it. The previous folder stays on the connection’s allowed list until removed in the folder and access editor.
- Turn on **Full access** during pairing or on an existing connection. The first folder becomes the default working directory. After sign-in the displayed agent can read, write and run arbitrary commands as your Windows user, including outside the folder, without administrator elevation. Review the other affected grants before turning full access off.
- Both options last until revoked. Under **Per-connection settings…** you can also choose the harness or tools only for that connection, or follow the global setting. The change applies from the next task on. Permissions stay the same.

## Choose access

For a real project, repeat `--folder` for each approved root at connection approval. Give each agent a separate grant with only the options needed for its task. Use separate worktrees for concurrent writers.

| Need | Options at approval and grant | Scope |
|---|---|---|
| Inspect source | No extra options | File reads under the root |
| Edit without running a program | `--write` | File reads and writes |
| Use reviewed tools | `--commands named` with optional `--write` | Select registered programs at grant time with `--program` or `--catalog` |
| Build, test or run project scripts | `--write --commands all` | Arbitrary commands with the Windows user's access |

**Programs can reach beyond the folder.** The root limits Ilson’s file tools and sets the working directory. A program runs with the Windows user’s permissions. It can write even when file tools are read-only.

Named programs receive their fixed arguments followed by the agent’s arguments. Validate those inputs. An interpreter or a build that executes editable code can allow arbitrary commands. Use a separate OS account or VM for untrusted projects.

## Expiry and replacement

- Timed grants default to 12 hours. Maximum is 72 hours for commands or writes and 8,760 hours for read-only files without commands. Choose an explicit short duration for temporary work.
- `reason: "expired"` means access stopped at the time limit. To retire an expired grant permanently, run `grant end` once and recheck its reason. To extend a renewable grant, `grant renew <uuid> <agent> --hours N` retains the rights and operation history.

Use **Edit…** on an agent row to change its folder, rights or duration with the same ID. Running tasks may stop and the agent starts a new operation history. Use **Reset time…** to change only the expiry. An expired grant can be edited after its time is reset. If it cannot be reset, for example because its work folder is gone, use **Retire…** and grant a new ID. **Retire…** ends the ID permanently.

For a **madang room worker**, ask the local lead to follow the worker replacement procedure before changing the ID. The room key binding and assignment do not transfer to the new ID.

To permanently retire one grant and check whether its worker stopped, use the exact lowercase connection UUID and participant ID.

```powershell
node src/cli.ts grant-stop <uuid> <agent> --wait-ms 8000 --json
```

`ended` confirms that the grant refuses new work. `drained` confirms that the live router observed the worker and its jobs stop. If false, repeat the same command to check again. If `uncertain` is true, check the actual files and task history before using any result. Madang key revocation and cloud session shutdown are separate steps.

To recheck earlier stops without stopping anything again, list the participants after the UUID.

```powershell
node src/cli.ts grant-stops <uuid> <agent> <agent> --json
```

It returns the same fields for each participant in the order given and changes nothing. It fails without an answer if any listed agent has no grant or no earlier `grant-stop` on that connection. `drained` still needs a confirmation from the live router. Until then `uncertain` can be a provisional true. Once a drained answer shows `uncertain` as true, it stays true. After a router restart, repeat `grant-stop`. In both commands `ended` is true only for an end for good. A grant that only expired can still be renewed.

To check one participant without reading every grant, name the connection and optionally the agent.

```powershell
node src/cli.ts grants --connection <uuid> --agent <agent> --json
```

The rows and fields match `grants --json`. Without `--agent` it lists the grants of that connection in issue order. An unknown connection or agent gives `[]`.

## Change the connection limits

Use the folder and access editor to change the connection limits. Check the affected grants and running tasks before applying. See [Choose access](#choose-access) for the effects on existing grants.

Use **Retire…** for one agent. In **Connections and access**, choose **Delete…** beside the connection name or **Delete connection…** in its details. Check the name and key before confirming. Deletion ends sign-in and access and removes connection data and dedicated task records. If tasks are running, records are cleaned up after the workers exit. Project files, including files in automatically created work folders, global settings, skills, MCP and other connections are preserved. Connections ended in older versions can be deleted from the same list.

- Add a [reviewed catalog](../CATALOG.md#register-and-grant-access) with `--catalog <label>` in either `named` or `all` mode. Repeat for each selected label. Without a command mode this selects `named`. Explicit `none` excludes catalogs. No mode automatically adds a catalog. In `all`, an unrestricted command still has the Windows user's access, including to other installed programs.
- `ceiling set` replaces the folder list and rights and retires incompatible grants. Replacing a program can end grants bound to its prior definition. `relabel <uuid> <current-label> <new-label>` changes the display label only.

[Try a 15-minute grant](practice.md) · [See which grants are active](operations.md#inventory)
