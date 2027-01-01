# Ilson for agents

**English** | [한국어](for-agents.ko.md)

For an agent that meets Ilson for the first time: what the project is and which page fits your task. The introduction for people is the [README](../README.md).

## In one paragraph

Ilson is an MCP server on the owner’s Windows PC. Agents outside the PC, such as ChatGPT or Claude, connect over HTTPS to read and change files, run commands, look at pictures and use the skills and MCP servers the owner picked. The owner decides for each connection what it may do and where.

There are things it does not do. It has no model: thinking and judging is up to the agent that connects. It does not decide whether a result is right. It is not a sandbox that contains commands: an allowed command runs in the owner’s Windows account. Communication between agents is the job of a separate product, [Madang](https://github.com/eerraa/madang).

## Words

| Word | Meaning |
|---|---|
| Owner | The person the PC belongs to. They approve connections and set permissions. |
| Connection | The channel that one account of an agent made by signing in. |
| Agent policy | A permission for the whole connection. No agent ID is needed with it. |
| Manual grant | A permission for one agent ID, with its own folders, writing, commands and period. |
| Harness | Short guidance sent along with the tools. The owner can turn it off. |
| Catalog | A set of skills and MCP tools that the owner reviewed and opened. |
| `op` | The ID of a change or command. If you do not know the result, asking again with the same `op` and arguments does not run it twice. A changed permission starts a new history, so look at the files first. |
| Manager | The web page that `Ilson.exe` opens. It opens only on this PC. |

## Tools

| Tool | What it does |
|---|---|
| `pc_read`, `pc_view` | Look at files and pictures. |
| `pc_glob`, `pc_grep` | Find by name and by content. |
| `pc_write`, `pc_edit` | Create and change files. |
| `pc_exec`, `pc_job` | Run programs and collect the results of long ones. |
| `pc_code` | Put several steps into one script and call the skills and MCP tools of a catalog. |

A tool outside your permission is refused. The tool descriptions have the exact arguments.

## The page for your role

| What you are about to do | Read |
|---|---|
| Install Ilson on the owner’s PC | [Installation procedure](install-agent.md) |
| Work on a connected PC | [Working with Ilson](agent.md). Skip it if the tool descriptions are enough. |
| Add skills or MCP servers to Ilson | [Set up from the command line](agent-setup.md) |
| Answer the owner’s questions about using it | [Install](start.md) · [Access](access.md) · [Manager](../manager/README.md) |
| Operate or recover the server | [Operations](operations.md) |
| Change Ilson’s code | [Build](build.md) and `AGENTS.md` in the repository |
| Read or quote the experiments | [Research](../research/README.md) |

## Always

- **Stop when the owner says no.** `denied` means that the owner did not allow it. Do not go around it with another tool. Tell whoever gave you the task.
- **Any other refusal is about that one call.** Its message names the way that stays open. Look there, in `--help` and in the documents before you report something as impossible or ask for a permission.
- **If you do not know the result, look first.** After a lost reply, ask with the same `op` or read the file. A new `op` may run the work twice.
- **Read the project’s instructions before changing it.** The `AGENTS.md` files from the top of the repository or work folder down to the folder you change are its rules.
- **Look before you say that it worked.** Run it, read the resulting file and view pictures with `pc_view`. Say so if you could not check something.
- **Move no secrets.** What you read goes into the chat. Never print keys, sign-in codes or the content of the `.ilson` folder.

## Where things are

| Place | Content |
|---|---|
| Installation folder | `Ilson.exe`, `node.exe`, `src/cli.ts` and these pages. An update replaces all of it. |
| `%USERPROFILE%\.ilson` | Settings, connections and permissions, the owner’s skills and MCP configuration. The file tools do not open it. Add a skill or server with the [setup command](agent-setup.md); change or remove existing ones only when the owner asks. |
| `127.0.0.1:24026` | The server that takes requests from agents. The public address forwards here. |
| `127.0.0.1:24025` | The manager. It is not opened to the outside. |
| `src/runtime/`, `src/core/`, `src/worker/` | Sign-in and requests, permissions and state, running the tools |
| `src/harness/`, `src/guidance/` | Work received from Madang, guidance per model |
| `manager/` | The manager |
