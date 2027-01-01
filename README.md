# Ilson

**English** | [한국어](README.ko.md)

**Let cloud AI agents work directly on your PC.** Connect Ilson to a chat agent such as ChatGPT or Claude, and it reads and edits your files, runs your programs and checks the result itself.

**[Download for Windows x64](https://github.com/eerraa/ilson/releases/download/v0.1.15/Ilson-0.1.15-portable-windows-x64.zip)** · [Install it yourself](docs/start.md) · [Let an agent install it](#let-an-agent-do-it) · [Design experiments](#design-experiments)

<picture><source media="(prefers-color-scheme: dark)" srcset="research/images/hands-en-dark.svg"><img src="research/images/hands-en-light.svg" alt="A cloud agent uses files, programs, skills and MCP servers on your PC through Ilson, as far as you allow"></picture>

## What changes

A chat agent is good at telling you how. Trying it on your PC is left to you. With Ilson the agent tries it itself and corrects what fails.

| | Until now | With Ilson |
|---|---|---|
| **Files** | You upload them and paste the answer back | It reads and edits them in the folder |
| **Running** | You run it and copy the errors | It runs programs, reads the errors and corrects them |
| **Checking** | It assumes that it worked | It opens the resulting files and pictures |
| **Your tools** | It does not know they exist | It uses the skills and MCP servers you allow |

Agents on your PC such as Codex and Claude Code already work this way. Ilson opens the same way of working to cloud agents. While your PC is on, you can hand over work in a chat from anywhere.

## What Ilson stands for

- **No fixed purpose.** It provides basic tools: files, commands, pictures and scripts. Coding, documents, data or CAD, anything the programs on your PC can do.
- **The agent decides how.** No rule book dictates the order of work.
- **Your own setup, reused.** Pick from the skills and MCP servers you already have.
- **Only as far as you allow.** Set the permission of each connection, watch it in the manager and stop it there.

## Get started

### Let an agent do it

Paste this into an agent that runs commands on this PC, such as Claude Code or Codex. It does the rest.

```prompt
https://raw.githubusercontent.com/eerraa/ilson/main/docs/install-agent.md
Read the page above and follow it to install Ilson on this PC.
When you are done, tell me only what I have to do myself.
```

### Do it yourself

Follow [Install Ilson](docs/start.md) one step at a time. It takes nine steps from the download to the first task and needs no domain of your own: Ilson’s window helps you get the public address through which a cloud agent reaches your PC. Ilson is free. The agent works on the plan and limits of the account you already use.

**Full access is preselected for your first connection.** It allows all files on this PC and running commands, without asking each time. After that, your last choice is preselected. For a first try, choose **Read only** and one folder at approval. A folder limits the file tools. A command you allow can reach beyond it. What an agent reads can end up in its chat, so keep secrets out of granted folders.

## Design experiments

We ran these in December 2026 while building Ilson. Agents using Ilson did real work and were graded, and the bad results are included. They show what is possible and why Ilson works the way it does. They are not scores of the current version.

| Test | Content |
|---|---|
| [Coding](research/coding.md) | Built from a specification alone and graded by hidden tests. Bugs from real repositories too. |
| [Pelican on a bicycle](research/drawing.md) | SVG drawings by seven models, side by side. |
| [Drawings to 3D](research/cad.md) | Parts built from 2D drawings, with their scores. |
| [Handing work over](research/handover.md) | Whether a finished result improves when a new worker takes over. |
| [Summary and data](research/README.md) | Methods and limits, the original data. |

## Learn more

| Question | Page |
|---|---|
| What can I allow, and how far? | [Access and the manager](docs/access.md) |
| How do I share skills and MCP servers? | [Catalogs](CATALOG.md) |
| Which tools does an agent get? | [Agent guide](docs/agent.md) |
| How can an agent understand this project? | [Ilson for agents](docs/for-agents.md) |
| How can several agents talk to each other? | [Madang](https://github.com/eerraa/madang) |
| How do I run or build it? | [Manager](manager/README.md) · [Operations](docs/operations.md) · [Build](docs/build.md) |

Under the [MIT License](LICENSE). Parts taken from Pi and OpenAI Codex follow [LICENSE.pi](LICENSE.pi) and `src/guidance/NOTICE.txt`. Ilson ships [ripgrep](https://github.com/BurntSushi/ripgrep) under its MIT License and [OpenAI’s tunnel client](https://github.com/openai/tunnel-client) under the Apache License 2.0. Their licenses are in `bin/tools`.
