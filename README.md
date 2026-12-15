# Ilson

**English** | [한국어](README.ko.md)

**Use your Windows files and tools from ChatGPT or Claude.**

Ilson is a remote MCP server that runs on your PC. Give each agent a folder, a set of permissions and an expiry time. Let it do the work locally and bring a short answer back to chat.

**[Download for Windows x64](https://github.com/eerraa/ilson/releases/download/v0.0.3/Ilson-0.0.3-windows-x64.zip)** · [Get started](docs/start.md) · [Open the manager guide](manager/README.md)

## What changed since the last test run?

Give an agent 15 minutes of read-only access to a folder with two test reports. Then ask in chat.

> **You** Compare yesterday’s failures with today’s on my PC. Show me only the new failures.
>
> **Agent** One new failure — `checkout_retries`.

In [this working example](docs/agent.md#compare-test-runs), one `pc_code` call reads both files and compares them locally. The reply contains the new failure and two read receipts. The full reports stay on the PC.

## What else can you do?

- **[Review code without allowing edits](docs/access.md).** Set a time limit for each agent and retire its access when the review ends.
- **[Run a long check](docs/agent.md#collect-a-long-job).** If a reply gets lost, collect the output by operation ID without starting the check again.
- **[Bring your own tools and skills](CATALOG.md#use-inside-pc_code).** The connector lists eight tools regardless of catalog size. Agents look up the tools and skill files they need on demand.
- **[Watch active work](docs/operations.md#recent-activity).** Inspect recent calls in the Windows manager and stop a running task.

## Before you connect

You need Windows x64, Node.js 24+ and a public HTTPS address that forwards to your PC. The optional manager requires the .NET 8 Desktop Runtime. [Verify the ZIP and try a 15-minute read-only grant](docs/start.md) or [build from source](docs/build.md).

**Start with file access only.** File tools stay inside the granted folder. Programs you allow can reach other files with your Windows account’s permissions. An agent can send what it reads back to the chat.
