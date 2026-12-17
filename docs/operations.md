# Operate an Ilson server

**English** | [한국어](operations.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Run these commands in the installed folder. For a new connection, use [First run](start.md).

## Connect a Pi session

A regular connection exposes eight remote tools. To manage a workflow, call `openPiWorkflow` in `src/pi.ts` from a trusted host. Pi Coding Agent SDK 1.10.0 handles sessions, argument validation, dispatch, steering and follow-ups. The host supplies the model and transport. A lost connection does not replay commands automatically.

1. Keep the private session directory outside the workspace and inaccessible to workers. Change `scope` and start fresh history for each task and grant generation. Sessions default to memory. The host can persist history with `SessionManager`. History may contain full messages and tool results.
2. Pass an authenticated MCP transport, worker ID and allowlist to `ilsonTools` in `src/pi-ilson.ts`. The list limits direct calls. Nested calls in `pc_code` retain the worker’s actual Ilson permissions. For a narrower policy, expose only host-approved operations.
3. Supply calls or answers through `receive` and check current evidence with `evidence`. Give `checkEvidence` the assigned check’s `op`, job ID and required inputs. It checks exit status, input matches, outputs and build warnings. Check untracked dependencies and actual coverage separately.
4. Start work with `run`. Missing or failed checks can request additional turns within the host’s `followUps` budget. Blocks and interruptions are reported separately. Use `compact` with a host-supplied summary. Resuming supplies earlier receipts for reference and requires a fresh comparison for acceptance. Call `session.dispose()` when finished.

## Configure effort guidance

The owner can select shared tool guidance by connection UUID. Refresh the tool list if the client caches it. The last command reads settings for one turn from standard input and leaves the connection profile unchanged.

```powershell
node src/cli.ts harness profile <uuid> persistent --json
node src/cli.ts harness profile <uuid> --json
node src/cli.ts harness profile <uuid> default --json
'{"effort":"ultra","allowDelegation":true}' | node src/cli.ts harness compose --json
```

`low`, `medium`, `high`, `xhigh` and `max` share one verification procedure. `ultra` defaults to an `xhigh` request and encourages proactive delegation only when separately authorized. `persistent` calls for review of the first candidate and verification after improvements. The request value `disabled` does not establish whether the model reasoned. Unrestricted root tasks have a 24-hour planning window renewable after 12 hours. Earlier limits and grant expiration still apply.

Keep `state` per conversation and supply it as `previous` on the next call. Set `event` to `turn`, `step`, `resume`, `compact` or `child`. The `base` selection uses explicit, saved and model defaults in that order. A full `collaboration` preset takes precedence over individual choices. Append `instructions` for this turn. Treat `next` as advice to the host. The host decides whether it can apply `configurationUpdate`. Only a trusted host should supply these settings. They cannot change private cloud instructions or effective reasoning effort.

## Recent activity

Run `node src/activity.ts` in the installation to see up to 100 recent server and agent events as JSON. The reader samples the last 64 KiB of each of the 100 most recently modified log files, including rotations. It omits request bodies, paths, connection IDs and command arguments. An incomplete final line is ignored. The skipped count indicates unreadable records or files.

The **Activity** view filters recent calls by connection, agent, tool, source and outcome. Run `node src/activity.ts inspect` for the local snapshot. A successful `pc_exec` call can still have a failed command. Match the short task reference to the final result. The router batches updates once a second and keeps up to 500 completed tasks in the local state database. The viewer samples up to 500 calls from recent agent logs. This limited history can contain gaps.

Select one running command or script and confirm **Stop task…** to request cancellation. Check the final result after the request. Stopping a script leaves already started commands running. Cancel those separately if needed. Changes already made remain in effect. Update both the server and app for task control. Older log entries may lack task references. No remote MCP tool is added.

## Inventory

For a read-only view of an existing installation, run `node src/cli.ts inventory --json`. The desktop app's **Access** view with its grants and **Tools** tab requires a CLI with this command. Each entry shows a connection's ceiling, grants, registered catalogs and other named programs with assigned agents. Use the short key to distinguish repeated labels in this view. It cannot replace a UUID in operator commands. Use non-sensitive names. Some names are hidden as `—`.

The snapshot omits paths, connection IDs, executable details, arguments and environment variables. It does not sweep connections, advance grant clocks, open manifests or run servers. Inactive connections may include stale approvals. An issued grant records an assignment at the time of the query. Folder access, server availability and manifest integrity still need separate checks.

## Start at sign-in

On Windows the optional **Ilson Manager** desktop app shows server status, controls and recent activity. You can set the server and the tray app to start independently when you sign in. Keep just one tray app responsible for automatic recovery during migration from the combined console.

From the installed server folder, use `node src/cli.ts logon on` to register **Ilson Server** in the current user's Windows Run key. Use `node src/cli.ts logon off` to remove it without stopping a running server. Both commands also recognize the previous installation's own `ilson.lnk` in the Startup folder. Running `on` verifies the Run command before removing that shortcut. If you move the installation, run `off` from its old folder first.

Check `node src/cli.ts logon status --json` for registration (`registered`), its location (`source`) and whether it appears enabled (`enabled`). If Windows disabled the entry, review **Settings → Apps → Startup**. The CLI keeps this Windows choice intact. A conflict means another installation or an unrecognized command owns the entry. Check the old installation and home before making changes.

## Automatic recovery

The background supervisor restarts a crashed router. If the supervisor itself exits unexpectedly, a running management app can restore the background server it observed. The tray watches the supervisor process and uses `observe --json` and `recover <run>` locally. Each observation applies to one installation and run. A shutdown invalidates it even during a restart. Foreground `start` sessions are excluded. Recovery preserves the admission pause and does not replay work. If both the app and supervisor exit, check status and use `up` to start again.

## Upgrade or pause

**Blocking requests also stops running work across connections.** Check pending tasks before pausing.

- Run `node src/cli.ts up` to start the background server and `node src/cli.ts shutdown` to end it. Active work may be interrupted. Check `node src/cli.ts status --json` for `router.live` and `stopped` after each change. A paused server stays paused across restarts. These commands leave the Windows logon setting unchanged.
- `router.harnessRevision` identifies the harness loaded at startup, independently of the package version and guide setting. The field is absent when the server is offline or the running version does not report it.
- For a temporary access stop, use `node src/cli.ts stop`, inspect its confirmation, and run `node src/cli.ts resume` to admit calls again. Check uncertain operations by their original ids before repeating them.

### Replace an installation

1. [Verify the new build](start.md) in a fresh folder. For a source build with the manager, include `--manager` again. For installations with the manager, check `Ilson.exe`, `MANAGER.md` and `MANAGER.ko.md`. Keep local settings separate.
2. Finish active work, save in-memory results and exit the tray app. From the current installation run `node src/cli.ts shutdown`.
3. Keep the previous folder for rollback. Put the verified build in its place and restore reviewed settings.
4. Run `node src/cli.ts up`. Verify the router, sign-in entries, connections, grants and manager. Restore the previous installation if verification fails.
