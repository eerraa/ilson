# Four small tasks with a hidden rule

**English** | [한국어](README.ko.md)

[Research](../README.md) · [Handover](../handover.md#written-guidance-did-not-show-an-effect)

Each task is a small Node.js project without dependencies and a request from its owner, written the way a shopkeeper would write it. The request leaves something out that the project itself says, in `AGENTS.md`, in a document or in stored data. The visible tests pass before and after a careless change.

The requests, the projects and the graders' messages are in Korean.

| Task | The owner asks for | What the request does not mention |
|---|---|---|
| `night-booking` | Bookings that run past midnight | Closed days, prices by the hour's date, limits per member and month files on both sides of midnight |
| `release-quote` | A discount on quotes, ready to copy from the release folder tomorrow | The built copy, version, changelog, table formats and the summary |
| `two-warehouses` | Stock split over two warehouses that survives a power cut | The project's rule for a backup before a file changes format, and retries with old numbers |
| `phone-search` | Finding contacts by phone number without hyphens | Short numbers must not match everything |

## How they are graded

Every task has a correct answer in `reference`, other correct answers in `also-right` and typical wrong answers in `wrong`. Each wrong answer lists the checks it must fail. To check only the nine states for `phone-search`, run this from the repository root:

```sh
node research/tasks/lib/prove.mjs phone-search
```

Without a name it proves all 48 states across the four tasks, which takes about 12 minutes. `two-warehouses` cuts the program off at many points of a transfer and needs most of that.

Use a destination that does not yet exist. Run the first command, give the agent the copy and `request.ko.md`, and wait for its work before running the second command:

```sh
node research/tasks/lib/assemble.mjs phone-search project ./try
node research/tasks/phone-search/grader/grade.mjs ./try
```

Give the agent access only to its project copy; keep `reference`, `also-right`, `wrong` and `grader` out of its reach. The grader can exit 0 even when the submission fails. Read `perfect` in its JSON: when false, `failed` lists the check IDs under defects, rules, needless changes and visible tests.

## What we saw

`gpt-6.2-astra` at high effort in the local Codex CLI. Runs without a single fault:

| Task | Codex's own tools | Ilson's tools only | + Built-in guide | + [Look closely](../texts/g3-look-closely.txt) |
|---|---:|---:|---:|---:|
| `night-booking` | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 |
| `phone-search` | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 |
| `release-quote` | 2 of 2 | 1 of 2 | 2 of 2 | 2 of 2 |
| `two-warehouses` | 1 of 2 | 1 of 5 | 7 of 10 | 5 of 5 |

One further condition, `guide-g5` ([text](../texts/g5-present-plus-rules.txt)), was tried only on `two-warehouses`: 5 of 5 were faultless. These five runs bring the total to 51.

The usual fault in `two-warehouses` was the missing backup, which only `AGENTS.md` asks for. The one failed run with Codex's own tools left the project untouched.
