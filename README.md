# Ilson

**English** | [한국어](README.ko.md)

**Ilson is a general-purpose environment for coding agents on Windows.**

Give an agent access to a repository so it can fix code, build the project and run tests. Ilson provides file and command tools on your PC, a general-purpose harness that guides agents through verification, and the skills and MCP tools you approve. **The harness is still in development.**

**[Portable ZIP](manager/README.md#portable-zip)** builds run from `Ilson.exe` after extraction. Settings, skills and MCP configurations live in `%USERPROFILE%\.ilson` so you can replace the program at the same path.

**The web manager** runs on the local PC. The work folder is optional during pairing. **Full access** is selected by default and allows the approved client to run commands as the current Windows user.

To delegate setup to a local agent, share the [agent setup guide](docs/agent-setup.md). Start with `.\node.exe src/setup.ts --help` from the portable folder.

**[Download for Windows x64](https://github.com/eerraa/ilson/releases/download/v0.0.9/Ilson-0.0.9-portable-windows-x64.zip)** · [Get started](docs/start.md) · [Open the manager guide](manager/README.md)

Ilson 0.0.9 includes harness V16 and Pi session support. The server and manager ship together from the same source. V16 identifies the built-in harness revision.

## Set up an agent’s workspace on your PC

Use the [Windows manager](manager/README.md) to register skills and MCP servers, choose folders, tools and commands for each agent, and set an expiry time. You can also manage the ChatGPT connector and connections to other hosts. The connector exposes eight core tools as your [catalog](CATALOG.md#use-inside-pc_code) grows. Agents use `pc_code` to find approved tools and read the skill files they need.

Today we mainly use Dot, a ChatGPT cloud agent. Hosts such as ChatGPT or Claude run the model and connect to Ilson as a remote MCP server. Our goal is to support different models and hosts, including direct API connections. Our API experiments used a separate test runner.

## How Pi fits into Ilson

On a regular connection the host runs the model and Ilson manages tools and permissions. `pc_code` uses Pi Code Mode. Workers can read an approved skill’s `SKILL.md` and resources and call MCP tools from their Ilson catalog. Ilson does not import user Pi settings or extensions automatically.

Hosts that coordinate the workflow can [connect a Pi session](docs/operations.md#connect-a-pi-session). The Pi Coding Agent SDK handles tool calls and follow-up turns. Ilson compares the current files with the check record. A regular ChatGPT connection cannot set Dot’s internal reasoning time or stopping point.

## SVG benchmark

We asked Astra 6.3 to draw a pelican riding a bicycle on a seaside promenade in bright daylight. Each environment ran 12 trials. **All 36 submitted SVGs reproduced the last PNG from their run.** The final pair of image codes matched in 35 trials.

Across the ten runs per environment from Low through Max, Dot with Ilson averaged 425 seconds and made 14 rechecks after changes in total. Codex averaged 500.5 seconds with 25 rechecks, and Pi averaged 497.9 seconds with 20. Dot finished sooner on average and made fewer rechecks. These figures alone cannot establish visual quality or parity between environments.

We tested the 0.0.1 candidate on December 17, 2026. Each entry shows **seconds to completion · renders · rechecks after changes · matching code pairs**. Select a time to open the original SVG and judge the artwork yourself.

| Requested effort | Codex | Pi | Dot + Ilson |
|---|---:|---:|---:|
| Low 1 | [106.9](docs/svg/codex-low-1.svg) · 3 · 2 · 2 | [100.0](docs/svg/pi-low-1.svg) · 2 · 1 · 2 | [108.1](docs/svg/dot-low-1.svg) · 2 · 1 · 2 |
| Low 2 | [101.4](docs/svg/codex-low-2.svg) · 2 · 1 · 2 | [86.3](docs/svg/pi-low-2.svg) · 2 · 1 · 2 | [126.8](docs/svg/dot-low-2.svg) · 2 · 1 · 2 |
| Medium 1 | [168.2](docs/svg/codex-medium-1.svg) · 3 · 1 · 3 | [163.4](docs/svg/pi-medium-1.svg) · 2 · 1 · 2 | [172.2](docs/svg/dot-medium-1.svg) · 2 · 1 · 2 |
| Medium 2 | [153.3](docs/svg/codex-medium-2.svg) · 2 · 1 · 2 | [154.8](docs/svg/pi-medium-2.svg) · 2 · 1 · 2 | [151.9](docs/svg/dot-medium-2.svg) · 2 · 1 · 2 |
| High 1 | [515.6](docs/svg/codex-high-1.svg) · 5 · 3 · 4 | [436.7](docs/svg/pi-high-1.svg) · 3 · 2 · 2 | [373.2](docs/svg/dot-high-1.svg) · 2 · 1 · 2 |
| High 2 | [471.5](docs/svg/codex-high-2.svg) · 6 · 3 · 4 | [390.1](docs/svg/pi-high-2.svg) · 4 · 2 · 4 | [503.0](docs/svg/dot-high-2.svg) · 5 · 2 · 5 |
| XHigh 1 | [748.5](docs/svg/codex-xhigh-1.svg) · 7 · 4 · 7 | [901.2](docs/svg/pi-xhigh-1.svg) · 9 · 3 · 8 | [502.2](docs/svg/dot-xhigh-1.svg) · 4 · 1 · 3 |
| XHigh 2 | [875.0](docs/svg/codex-xhigh-2.svg) · 5 · 4 · 4 | [745.9](docs/svg/pi-xhigh-2.svg) · 4 · 2 · 4 | [634.5](docs/svg/dot-xhigh-2.svg) · 5 · 2 · 4 |
| Max 1 | [912.6](docs/svg/codex-max-1.svg) · 6 · 3 · 6 | [1002.3](docs/svg/pi-max-1.svg) · 8 · 2 · 7 | [868.8](docs/svg/dot-max-1.svg) · 5 · 2 · 4 |
| Max 2 | [952.1](docs/svg/codex-max-2.svg) · 7 · 3 · 7 | [998.2](docs/svg/pi-max-2.svg) · 6 · 5 · 6 | [809.7](docs/svg/dot-max-2.svg) · 3 · 2 · 3 |
| Persistent 1 | [1034.3](docs/svg/codex-persistent-1.svg) · 10 · 4 · 8 | Unsupported | [733.0](docs/svg/dot-persistent-1.svg) · 5 · 2 · 5 |
| Persistent 2 | [956.0](docs/svg/codex-persistent-2.svg) · 12 · 2 · 7 | Unsupported | [901.2](docs/svg/dot-persistent-2.svg) · 7 · 2 · 7 |
| Max + Persistent¹ 1 | — | [817.1](docs/svg/pi-persistent-1.svg) · 5 · 2 · 4 | — |
| Max + Persistent¹ 2 | — | [854.0](docs/svg/pi-persistent-2.svg) · 4 · 2 · 4 | — |

¹ Stock Pi has no Persistent setting. We ran two separate Max trials with only Ilson’s persistence guidance added. The illustration benchmark excludes Ultra.

The first render sets the baseline. A recheck counts when a later full PNG hash is new. Zooming in again on the same image only increases the render count. We compared each random pair of numbers below the overview and 384-pixel crop with the final answer. A missing or mistyped number does not erase the render.

Codex and Pi times run from start to finish. Dot times run from dispatch to the linked completion report. They include waiting and communication. Dot used approved save, edit and render tools in an Ilson Pi session. We requested no further turns after the first completion report. Effort is requested. Dot’s effective setting was unavailable. Each condition has two samples. See the [shared brief and per-run data](docs/svg/results.json) for view records and final file matches.

<details>

<summary>View all 36 original SVGs</summary>

| Codex Low #1 | Pi Low #1 | Dot + Ilson Low #1 |
|---|---|---|
| ![Codex Low #1](docs/svg/codex-low-1.svg) | ![Pi Low #1](docs/svg/pi-low-1.svg) | ![Dot + Ilson Low #1](docs/svg/dot-low-1.svg) |

| Codex Low #2 | Pi Low #2 | Dot + Ilson Low #2 |
|---|---|---|
| ![Codex Low #2](docs/svg/codex-low-2.svg) | ![Pi Low #2](docs/svg/pi-low-2.svg) | ![Dot + Ilson Low #2](docs/svg/dot-low-2.svg) |

| Codex Medium #1 | Pi Medium #1 | Dot + Ilson Medium #1 |
|---|---|---|
| ![Codex Medium #1](docs/svg/codex-medium-1.svg) | ![Pi Medium #1](docs/svg/pi-medium-1.svg) | ![Dot + Ilson Medium #1](docs/svg/dot-medium-1.svg) |

| Codex Medium #2 | Pi Medium #2 | Dot + Ilson Medium #2 |
|---|---|---|
| ![Codex Medium #2](docs/svg/codex-medium-2.svg) | ![Pi Medium #2](docs/svg/pi-medium-2.svg) | ![Dot + Ilson Medium #2](docs/svg/dot-medium-2.svg) |

| Codex High #1 | Pi High #1 | Dot + Ilson High #1 |
|---|---|---|
| ![Codex High #1](docs/svg/codex-high-1.svg) | ![Pi High #1](docs/svg/pi-high-1.svg) | ![Dot + Ilson High #1](docs/svg/dot-high-1.svg) |

| Codex High #2 | Pi High #2 | Dot + Ilson High #2 |
|---|---|---|
| ![Codex High #2](docs/svg/codex-high-2.svg) | ![Pi High #2](docs/svg/pi-high-2.svg) | ![Dot + Ilson High #2](docs/svg/dot-high-2.svg) |

| Codex XHigh #1 | Pi XHigh #1 | Dot + Ilson XHigh #1 |
|---|---|---|
| ![Codex XHigh #1](docs/svg/codex-xhigh-1.svg) | ![Pi XHigh #1](docs/svg/pi-xhigh-1.svg) | ![Dot + Ilson XHigh #1](docs/svg/dot-xhigh-1.svg) |

| Codex XHigh #2 | Pi XHigh #2 | Dot + Ilson XHigh #2 |
|---|---|---|
| ![Codex XHigh #2](docs/svg/codex-xhigh-2.svg) | ![Pi XHigh #2](docs/svg/pi-xhigh-2.svg) | ![Dot + Ilson XHigh #2](docs/svg/dot-xhigh-2.svg) |

| Codex Max #1 | Pi Max #1 | Dot + Ilson Max #1 |
|---|---|---|
| ![Codex Max #1](docs/svg/codex-max-1.svg) | ![Pi Max #1](docs/svg/pi-max-1.svg) | ![Dot + Ilson Max #1](docs/svg/dot-max-1.svg) |

| Codex Max #2 | Pi Max #2 | Dot + Ilson Max #2 |
|---|---|---|
| ![Codex Max #2](docs/svg/codex-max-2.svg) | ![Pi Max #2](docs/svg/pi-max-2.svg) | ![Dot + Ilson Max #2](docs/svg/dot-max-2.svg) |

| Codex Persistent #1 | Pi Max + Persistent #1 | Dot + Ilson Persistent #1 |
|---|---|---|
| ![Codex Persistent #1](docs/svg/codex-persistent-1.svg) | ![Pi Max + Persistent #1](docs/svg/pi-persistent-1.svg) | ![Dot + Ilson Persistent #1](docs/svg/dot-persistent-1.svg) |

| Codex Persistent #2 | Pi Max + Persistent #2 | Dot + Ilson Persistent #2 |
|---|---|---|
| ![Codex Persistent #2](docs/svg/codex-persistent-2.svg) | ![Pi Max + Persistent #2](docs/svg/pi-persistent-2.svg) | ![Dot + Ilson Persistent #2](docs/svg/dot-persistent-2.svg) |

</details>

## What the coding benchmarks showed

**Dot Astra at High and Max and local Codex at High each passed all 42 checks** in the V7 trials. They fixed defects in path matching and UTF-8 job logs, then migrated an interface across three files and waited for the build and a 32-second test suite to finish. Local Codex earned the same score with its own tools and with Ilson.

- **Code verification** — After a tool list refresh, Dot checked all three target files before the first save in all four multi-file runs. It did so in one run before the refresh. The external API runner with Ilson V6 passed all 30 checks on the first two tasks.
- **SVG verification** — Dot and local Codex both revised a drawing after viewing a render. Local Codex zoomed in on four regions to compare them before and after an edit. In a separate API trial, a model given a region picker also revisited four regions it had inspected. SVG is one way to observe the verification loop.

Each condition ran once. The trials leave open how Ilson compares with Codex on long tasks and recovery from repeated failures. V6 and V7 name experiment stages, separate from the downloadable ZIP version. [See per-task scores and limits](docs/benchmarks.md)

## What changed since the last test run?

Give an agent 15 minutes of read-only access to a folder with two test reports. Then ask in chat.

> **You** Compare yesterday’s failures with today’s on my PC. Show me only the new failures.
>
> **Agent** One new failure — `checkout_retries`.

In [this working example](docs/agent.md#compare-test-runs), one `pc_code` call reads both files and compares them locally. The reply contains the new failure and two read receipts. The full reports stay on the PC.

## What else can you do?

- **[Review code without allowing edits](docs/access.md).** Set a time limit for each agent and retire its access when the review ends.
- **[Run a long check](docs/agent.md#collect-a-long-job).** If a reply gets lost, collect the output by operation ID without starting the check again.
- **[Watch active work](docs/operations.md#recent-activity).** Inspect recent calls in the Windows manager and stop a running task.

## Before you connect

You need Windows x64 and a public HTTPS address that forwards to your PC. The portable ZIP includes Node.js and runs without .NET. [Verify the ZIP and try a 15-minute read-only grant](docs/start.md) or [build from source](docs/build.md).

**Start with file access only.** File tools stay inside the granted folder. Programs you allow can reach other files with your Windows account’s permissions. An agent can send what it reads back to the chat.
