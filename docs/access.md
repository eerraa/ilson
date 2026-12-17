# Choose what an agent can do

**English** | [한국어](access.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

**A connection sets the limits. A grant gives one agent access.** Approving a connection alone does not let an agent read a file. A grant selects one existing folder within those limits, including its subfolders.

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

- Default lifetime is 12 hours. Maximum is 72 hours for commands or writes and 8,760 hours for read-only files without commands. Choose an explicit short duration for temporary work.
- `reason: "expired"` means access stopped at the time limit. To retire an expired grant permanently, run `grant end` once and recheck its reason. To extend a renewable grant, `grant renew <uuid> <agent> --hours N` retains the rights and operation history.

In the optional Windows manager, open **Access** to review and confirm a **New grant…** or **Retire…** a grant permanently. Use **Reset time…** to change only the expiry and keep the ID. **Change grant…** retires the old ID and issues a new one in a single transaction. Give the remote agent the new ID. The CLI requires separate steps to end a grant and issue another.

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

Use **Edit scope…** on the **Scope** tab to change the connection limits. Check the affected grants and running tasks before applying. See [Choose access](#choose-access) for the effects on existing grants.

Use **Retire…** for one agent. **Revoke connection…** in the danger zone of the **Scope** tab revokes the whole connection and its login tokens. Both open on a review that counts the affected grants and running work.

- Add a [reviewed catalog](../CATALOG.md#register-and-grant-access) with `--catalog <label>` in either `named` or `all` mode. Repeat for each selected label. Without a command mode this selects `named`. Explicit `none` excludes catalogs. No mode automatically adds a catalog. In `all`, an unrestricted command still has the Windows user's access, including to other installed programs.
- `ceiling set` replaces the folder list and rights and retires incompatible grants. Replacing a program can end grants bound to its prior definition. `relabel <uuid> <current-label> <new-label>` changes the display label only.

[Try a 15-minute grant](start.md) · [See which grants are active](operations.md#inventory)
