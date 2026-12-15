# Operate an Ilson server

**English** | [한국어](operations.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Run these commands in the installed folder. For a new connection, use [First run](start.md).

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
- For a temporary access stop, use `node src/cli.ts stop`, inspect its confirmation, and run `node src/cli.ts resume` to admit calls again. Check uncertain operations by their original ids before repeating them.

### Replace an installation

1. [Verify the new build](start.md) in a fresh folder. For a source build with the manager, include `--manager` again. For installations with the manager, check `Ilson.exe`, `MANAGER.md` and `MANAGER.ko.md`. Keep local settings separate.
2. Finish active work, save in-memory results and exit the tray app. From the current installation run `node src/cli.ts shutdown`.
3. Keep the previous folder for rollback. Put the verified build in its place and restore reviewed settings.
4. Run `node src/cli.ts up`. Verify the router, sign-in entries, connections, grants and manager. Restore the previous installation if verification fails.
