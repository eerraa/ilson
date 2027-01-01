# Operate an Ilson server

**English** | [한국어](operations.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Run these commands in PowerShell from the installed folder. With the portable ZIP, use `.\node.exe` wherever a command starts with `node`; no separate Node.js install is needed. For a new connection, follow [Option B · PowerShell](practice.md#option-b--powershell).

## How Ilson runs tools and tasks

One installation and version serve both uses. Both share the state database, grants, policy checks and workers in `src/state.ts`, `src/grants.ts`, `src/core/` and `src/worker/`.

- For a connector, `src/runtime/` handles OAuth and MCP. ChatGPT or another client chooses the tools. An ordinary connection needs no Pi session or model transport.
- For work handed over by Madang, `src/harness/` tracks attempts, prevents duplicate execution and records verification and acceptance. In `mcp` mode the client calls tools directly. In `pi_bridge` mode Pi coordinates the session and an external host runs the model. They exchange requests and replies as files, through `src/harness/transports/`. Model-specific guidance lives in `src/guidance/`. The lead decides whether to accept the result.

A host can opt into `createWorkflow` in `src/workflow.ts` for each task. The host supplies authorized operations and a fingerprint of all inputs. The workflow orders inspection, optional preflight, editing and the assigned check. A `verified` result means the check passed for that revision. Recheck `status()` before reporting and withhold acceptance while busy or if inputs differ. This module never calls a model or grants access. A standalone MCP connection does not activate it.

Madang loads these installed paths directly. Keep them stable across internal moves.

- Host commands and grant control use `src/cli.ts`, `src/management-input.ts`, `src/management-state.ts` and `src/grant-stop.ts`.
- Sessions, verification and drain checks run through `src/host-child.ts`. Install an Ilson that includes this file before updating Madang.
- Integration tests also use `src/pi-task.ts`, `src/state.ts` and `src/verifier.ts`. Their `test/engine/fixture.ts` helper is available only in a source checkout.

## Connect a Pi session

A trusted host can use the built-in file bridge directly. Start with three separate local folders. Only the assigned peer may read and write the empty exchange folder. Exclude private history from all worker grants. Supply an authenticated RPC connection, a unique grant generation and task ID, a synchronous check of both grants and an absolute deadline in Unix milliseconds. Give the host sole ownership of the session. In this example the host runs the assigned check and records its latest `{ op, job, required, build? }` receipt, or returns `undefined` until available. For other tasks supply a trusted `evidence` function instead of `check`.

```ts
import { openIlsonTask } from './src/pi-task.ts'

const flow = await openIlsonTask({
  rpc, agent, generation, task, cwd, privateDir, exchangeDir,
  authorized, deadline, effort: 'persistent', followUps: 1,
  allow: ['pc_read', 'pc_edit', 'pc_job'],
  check: () => latestAssignedCheck,
})
try {
  const result = await flow.run(prompt)
  console.log(result.status)
} finally { flow.dispose() }
```

Read `turn-N.json` starting at zero. Match `base` to the last request ID, retain the first `keep` messages and append the new messages. Retain tools and instructions when omitted. Decode image files as Base64 and verify their SHA-256. Create `reply-N.json` once with the same `id` and a `reply` containing text or Pi tool calls. Stop at `closed`, expiry or interruption. The bridge waits for the same reply and never resends a command. `requestedProfile` records the request only. The peer still controls inference.

Save `flow.filename` privately. After interruption, reconcile outstanding operations before opening the same task with `resume` set to that filename and a fresh empty exchange directory. For an idle session use `flow.compact(summary, tokensBefore, keepRecentTokens)` with a trusted summary. Pi selects the recent history boundary when a positive retention budget is given. No extra model is called. Revoke peer access and remove sensitive exchange data according to your retention policy.

Model guidance is optional. Pass the `modelId` of the model the host actually runs, for example `openai/gpt-6.2-astra`. Ilson asks `codexGuidance` in `src/codex-guidance.ts` for text based only on that ID, the requested `effort`, the persistence the host applied, the delegation permission it actually granted and the task deadline. Pi adds the text once after the grant instruction in its addendum. The bridge forwards it as a trusted instruction only when the addendum matches exactly. Task messages and tool results never become instructions. Without `modelId`, or for a model without guidance, prompts and packets stay unchanged. An invalid ID is rejected before any session or exchange file is written. The model ID becomes part of the task scope, so resume with the same `modelId`. When you call `openPiWorkflow` with `createPiBridge` yourself, pass `modelSettings(host)` from `src/harness/pi.ts` as the bridge's third argument so both use the same values. Ilson's own bridge has no model runner. The peer that writes `reply-N.json` still chooses and runs the model and decides how to use the guidance. The file bridge communicates only through the exchange folder. For a Madang host, pass the task’s Madang reporting callback as `onProgress` to `openIlsonTask`. A peer may include a public `progress` string of up to 500 characters alongside a tool-call reply. The bridge validates the request ID and tool calls before passing the note to the host. The host binds the room and instruction. A standalone bridge without that callback has no automatic Madang connection.

Model guidance is scoped to the isolated Ilson SDK session. The local Pi CLI keeps its own settings, system prompt, extensions and sessions. For work handed over by Madang the Madang host opens the session and connects reporting and submission when the owner registers both `pi_bridge` and a dedicated `bridge` configuration. The external model runner watches the exchange directory and includes `acceptedModel` and `acceptedProfile` in every response to accept the requested `requestedModel` and `requestedProfile`. These acknowledgments cannot independently prove inference settings. The host marks a well-formed proposed reply as a `candidate`. File reads and searches use temporary request and response rows in the private Ilson state database. The router rechecks the authority for that attempt. Reading the response removes the row. Leftover rows are cleared after expiry or on router restart. Passing a required check and acceptance by the lead are separate steps.

Edit `src/guidance/profiles.json` in the Ilson source tree. The optional `priority` array appears once before the full model base. It asks for verification evidence, missing checks and public updates with the first tool call and on meaningful progress. The host still controls permissions and deadlines. Keep long base instructions in the Markdown file named by `base` in the same directory. Add sentences to the arrays in composition order, `common`, `models.<id>.extra`, `efforts.<level>`, then `models.<id>.efforts.<level>`. Effort notes apply only to levels listed for that model. The list defines guidance combinations. The host must confirm actual model support. Text cannot extend permissions or time limits.

- Run `node src/guidance-cli.ts list` to see the combinations.
- Run `node src/guidance-cli.ts check` to validate the configuration and all combinations.
- Run `node src/guidance-cli.ts show openai/gpt-6.2-astra high` to inspect the text with default permissions.

A new host process loads edited instructions. Open a new workflow to change the selected effort or a policy that conflicts with fixed session guidance. Madang pins the source hash at enrollment, so verify and re-enroll the Ilson installation after changes.

A regular connection exposes nine remote tools. When guidance is on, reconnect to receive the short guide at MCP initialization. The client decides how to use them.

To run a Pi session, a trusted host calls `openPiWorkflow` in `src/harness/pi.ts`. Pi Coding Agent SDK 1.10.0 composes the tool guidance, validates arguments and handles tool calls, steering and follow-ups. The host supplies inference and transport.

1. Keep the private session directory outside the workspace and inaccessible to workers. Change `scope` and start fresh history for each task and grant generation. Sessions default to memory. The host can persist history with `SessionManager`. History may contain full messages and tool results.
2. Pass an authenticated MCP transport, worker ID and allowlist to `ilsonTools` in `src/harness/pi-ilson.ts`. The list limits direct calls. Nested calls in `pc_code` retain the worker’s actual Ilson permissions. For a narrower policy, expose only host-approved operations.
3. Supply `receive` directly or use `createPiBridge(exchange)` from `src/harness/pi-bridge.ts`. For each request, deliver the active tools, instructions and task messages to the authorized recipient. Return the same request ID with an answer or a list of tool calls. Keep the transport bound to one task. Requests can include file contents and images. Do not forward them to other sessions. A connector alone cannot replace a cloud agent’s internal instructions or force another model call.
4. Use the host’s `evidence` callback to check the assigned operation, job ID and required inputs with `checkEvidence`. For a build-dependent check, also pin the build and specify which artifacts the check must consume. Without that argument the function verifies only the check. Review dependencies outside the declared inputs and actual test coverage separately.
5. Start work with `run`. Missing or failed checks can request additional turns within `followUps`. Blocks and interruptions are reported separately. On transport loss, reconcile operations before retrying. Use `compact` with a host-supplied summary. On resume, recheck earlier receipts before acceptance. Call `session.dispose()` when finished.

For example, use the operation and job IDs recorded by the trusted host when it ran the build and test.

```ts
const evidence = () => checkEvidence(rpc, agent, check.op, check.job,
  ['test.mjs', 'dist/app.js'], {
    op: build.op, job: build.job,
    required: ['src/app.ts', 'build.mjs'],
    artifacts: ['dist/app.js'],
  })
```

## Configure effort guidance

For hosts that run the turn themselves, such as a Pi session. The command reads settings for one turn from standard input. Guidance for cloud connections does not depend on the reasoning effort.

```powershell
'{"effort":"ultra","allowDelegation":true}' | node src/cli.ts harness compose --json
```

`low`, `medium`, `high`, `xhigh` and `max` share one verification procedure. `ultra` defaults to an `xhigh` request and encourages proactive delegation only when separately authorized. `persistent` calls for review of the first candidate and verification after improvements. The request value `disabled` does not establish whether the model reasoned. Unrestricted root tasks have a 24-hour planning window renewable after 12 hours. Earlier limits and grant expiration still apply.

Keep `state` per conversation and supply it as `previous` on the next call. Set `event` to `turn`, `step`, `resume`, `compact` or `child`. The `base` selection uses explicit, saved and model defaults in that order. A full `collaboration` preset takes precedence over individual choices. Append `instructions` for this turn. Treat `next` as advice to the host. The host decides whether it can apply `configurationUpdate`. Only a trusted host should supply these settings. They cannot change private cloud instructions or effective reasoning effort.

## Recent activity

Run `node src/activity.ts` in the installation to see up to 100 recent server and agent events as JSON. The reader samples the last 128 KiB of each of the 100 most recently modified log files, including rotations. It omits request bodies, paths, connection IDs and command arguments. The **Activity** screen also shows the file a call was about, the skill or MCP tool it used, or the name the agent gave its command together with the command itself. A command is kept in Ilson’s log on this PC up to 600 characters. Parts that look like a password, token or key are hidden, but not every secret can be recognized. A refused call also shows the reason Ilson gave. The output of a command, and the input of a skill or MCP tool, are not recorded. An incomplete final line is ignored. The skipped count indicates unreadable records or files.

The local log records requested offsets and limits and whether a read used a cursor. For each successful file read, including those inside `pc_code`, it records the first line, line count, source byte range, file size, total lines, answer budget, line numbering, split lines and where the page stopped. Short identifiers link the file and its revision to completed writes. The log omits file contents, full versions and cursor values. Folder listings are marked separately.

From a source checkout, run `node scripts/read-tally.mjs <from-UTC> [until-UTC]` with ISO times ending in `Z`. The start is inclusive and the optional end exclusive. The script reads local agent logs including both rotations and prints aggregate counts only. It never opens the files named in those logs.

`samePath` counts repeat reads of a logged path by the same caller on a connection. `uninterrupted` excludes pairs with an intervening call by that caller on that path. Both include folders and failures. `causes` compares successive successful pages of the same file, including across edits. `uninterruptedCauses` compares only measured file pairs from `uninterrupted`. Successful reads without page or folder metadata count as `unmeasured`.

`firstStop` counts how the earlier page ended. Reaching an explicit line limit counts as `requested`. `firstAnswerCut` counts a continuation at the exact byte where a server cap stopped that page. `defaultLinesWithinBudget` counts continuations after the default line cap where the remaining source from the earlier start would fit the byte budget before formatting and JSON overhead. A changed revision with no matching completed write is an `unattributedChange`. These counts describe what was read and cannot establish why an agent needed it.

The **Activity** view filters recent calls by connection, agent, tool, source and outcome. The connection and the agent apply to the running tasks as well. Run `node src/activity.ts inspect` for the local snapshot. A successful `pc_exec` call can still have a failed command. Match the short task reference to the final result. The router batches updates once a second and keeps up to 500 completed tasks in the local state database. The viewer samples up to 500 calls from recent agent logs. A `pc_view` call appears under its own name. On a policy connection, different windows of one conversation can have different caller tags. A task result alone does not identify the caller that started it. This limited history can contain gaps.

Select one running command or script and confirm **Stop task…** to request cancellation. Check the final result after the request. Stopping a script leaves already started commands running. Cancel those separately if needed. Changes already made remain in effect. Older log entries may lack task references. No remote MCP tool is added.

## Inventory

For a read-only view of an existing installation, run `node src/cli.ts inventory --json`. Each entry shows a connection's ceiling, grants, registered catalogs and other named programs with assigned agents. Use the short key to distinguish repeated labels. It cannot replace a UUID in operator commands. Use non-sensitive names. Some names are hidden as `—`.

The snapshot omits paths, connection IDs, executable details, arguments and environment variables. It does not sweep connections, advance grant clocks, open manifests or run servers. Inactive connections may include stale approvals. An issued grant records an assignment at the time of the query. Folder access, server availability and manifest integrity still need separate checks.

## Start at sign-in

Turn it on or off in the manager under **Settings → General → Automatic start**. **Overview** shows the present state too. With commands, do it as follows.

From the installed server folder, use `node src/cli.ts logon on` to register **Ilson Server** in the current user's Windows Run key. Use `node src/cli.ts logon off` to remove it without stopping a running server. After moving the installation or Node, run `on` again from the new folder. It replaces the old entry. While it is on, Ilson removes the Windows download mark from its own `bin\logon.exe`. Otherwise Windows would ask at every sign-in whether to run it.

Check `node src/cli.ts logon status --json` for registration (`registered`) and whether it appears enabled (`enabled`). If Windows disabled the entry, review **Settings → Apps → Startup**. The CLI keeps this Windows choice intact. A conflict means another installation or an unrecognized command owns the entry. Check the old installation and home before making changes.

## Automatic recovery

The background supervisor restarts a crashed router. It also starts the web manager and brings it back when it has ended. If the supervisor itself exits unexpectedly, the open web manager offers **Recover earlier run** for the background server it observed. A local host can do the same with `observe --json` and `recover <run>`. Each observation applies to one installation and run. A shutdown invalidates it even during a restart. Foreground `start` sessions are excluded. Recovery preserves the admission pause and does not replay work. If the manager was closed too, check status and use `up` to start again.

## Move to another public address

Connections keep their names, access, work folders, skill and MCP choices and task records. Only the ChatGPT sign-ins have to be made again.

1. Prepare the new address and leave the previous one in place until you have finished.
   - **To Tailscale Funnel**, for example from a Cloudflare Tunnel: Under **Settings → Public address → Change…**, choose **Tailscale Funnel (recommended)** and follow the window up to **Make public**. The server can keep running meanwhile.
   - **To another address:** Set up its HTTPS forwarding yourself.
2. Shut the server down and open the same window again. Choose the kind of the new address: with Tailscale the new `.ts.net` address appears, otherwise enter it. Click **Review address**. Check the review and click **Move the connections**. Then start the server.
3. In **Connections and access**, open a connection and click **Reconnect…**. In ChatGPT, create a new connector with the new address and compare the numbers. Repeat this for each connection.
4. When all of them work, open **Settings → Public address → Check…** and click **Finish…**. This deletes the previous sign-ins. Now you can turn off the previous tunnel.

Until you finish, **Undo…** in the same window brings back the previous address and its sign-ins. Shut the server down first. Sign-ins made at the new address then end. A copy of the state before the move stays in `backups` in the data folder. It holds connection data, so delete it yourself once you no longer need it.

## Upgrade or pause

**Blocking requests also stops running work across connections.** Check pending tasks before pausing.

- Run `node src/cli.ts up` to start the background server and `node src/cli.ts shutdown` to end it. Active work may be interrupted. Check `node src/cli.ts status --json` for `router.live` and `stopped` after each change. A paused server stays paused across restarts. These commands leave the Windows logon setting unchanged.
- `router.harnessRevision` identifies the harness loaded at startup, independently of the package version and guide setting. The field is absent when the server is offline or the running version does not report it.
- For a temporary access stop, use `node src/cli.ts stop`, inspect its confirmation, and run `node src/cli.ts resume` to admit calls again. Check uncertain operations by their original ids before repeating them.

### Replace an installation

1. [Verify the new build](start.md) in a fresh folder. For a source build with the manager, include `--manager` again. For installations with the manager, check `Ilson.exe`, `MANAGER.md` and `MANAGER.ko.md`. Keep local settings separate.
2. Finish active work, save in-memory results and run `node src/cli.ts shutdown` from the current installation. If the manager is open, press **Quit manager**. With no tab open it closes by itself soon.
3. Keep the previous **program** folder for rollback. Put the verified build at the original path and use the same Ilson data folder (`ILSON_HOME` if set). You do not need to copy or overwrite the data folder.
4. Run `node src/cli.ts up`. Verify the router, sign-in entries, connections, grants and manager. If verification fails, shut down the new server and quit its manager. Move the new program folder aside, put the previous one back at its original path, then repeat the checks. If the older build reports incompatible data, leave `state.db` and the data folder in place. Return to the program version that last opened this home successfully.
