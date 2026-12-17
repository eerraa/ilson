# Coding and SVG benchmarks

**English** | [한국어](benchmarks.ko.md)

[Ilson](../README.md) · [First run](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Ilson is a general-purpose environment for coding agents on Windows. Its harness is still in development. These experiments through December 16, 2026 show how agents fixed code, checked their work and where they fell short.

The latest [36 SVG runs and original illustrations](../README.md#svg-benchmark) used a separate protocol. The notes below apply to the earlier experiments.

## Before you read the numbers

- **One run per condition.** Each task ran once for each agent, tool set and effort setting. Nothing here measures variance or repeatability.
- **V6 and V7 are experiment stages.** They name internal test builds of the tools and guidance. They are not release numbers and do not match any release ZIP.
- **Effort is what was requested.** For cloud runs the requested and accepted effort matched. The effort the host actually applied cannot be observed.
- **Call counts belong to their path.** Each path records calls in its own unit, listed below. Compare counts within a path. Do not read them as speed or efficiency ratios between paths. Elapsed times are not compared between paths either.
- **Seeded faults are test material.** Two coding tasks start from Ilson code with faults planted for the test. They are not defects in the shipped product.

The raw run records contain host details and stay private. The figures below come from them.

## Three experiment paths

| Path | Agent and host | How it works on files | One counted call |
|---|---|---|---|
| Dot | A ChatGPT cloud agent using `gpt-6.3-astra` at High or Max for coding tasks | Only through the Ilson connector: direct tools, `pc_code` scripts and programs the PC owner named. No general shell. | A direct request that reaches Ilson. Tool calls inside `pc_code` are counted separately. Task messages and status reports are excluded. |
| Local Codex | Codex App Server 0.177.4 on the PC, `gpt-6.3-astra` at High for coding tasks | Either Codex's own tools (read, patch, approved commands) in an isolated folder, or Ilson over MCP with an equivalent folder and named programs | A command or patch recorded by App Server, or a direct Ilson request |
| API runner | A test script that calls the OpenAI Responses API with `gpt-6.3-astra` | Function calls routed to Ilson tools, or to local functions written for the test | A function call made by the model |

The API runner is an external test runner written for these experiments. It is not an Ilson feature and does not ship with Ilson. Its direct-function arm calls local Node functions without going through Ilson. That arm is neither local Codex nor a general shell.

## Coding

### Tasks and scoring

| Task | What the agent fixes | External checks | Starting score |
|---|---|---:|---:|
| Path selector | Wildcard and Windows path matching in a file selector, seeded from Ilson code | 13 | 10/13 |
| UTF-8 job log | Reading a job log across buffer boundaries, running jobs and lost processes, seeded from Ilson code | 17: 6 public, 11 hidden | 12/17 |
| Three-file interface change | A size API change across three modules, written for this test | 12, plus syntax checks and public tests with a 32-second delay | 8/12 |

The score is the number of external checks a submission passes. The grader runs them in a fresh folder after the agent finishes. The UTF-8 job log score includes six public tests.

### Results

| Path | Effort | Path selector | UTF-8 job log | Three-file change | Total |
|---|---|---:|---:|---:|---:|
| Starting code | — | 10/13 | 12/17 | 8/12 | 30/42 |
| Local Codex, own tools | High | 13/13 | 17/17 | 12/12 | 42/42 |
| Local Codex + Ilson V6 | High | 13/13 | 17/17 | 12/12 | 42/42 |
| Local Codex + Ilson V7 | High | 13/13 | 17/17 | 12/12 | 42/42 |
| API runner + Ilson V6 | High | 13/13 | 17/17 | not run | — |
| Dot + Ilson V6, guidance pasted once | High, Max | 13/13 each | not run | not run | — |
| Dot + Ilson V7 | High | 13/13 | 17/17 | 12/12 | 42/42 |
| Dot + Ilson V7 | Max | 13/13 | 17/17 | 12/12 | 42/42 |

Each submission passed all fixed checks for the task it attempted. Dot V7 ran each task twice, before and after a tool list refresh, and scored 42/42 at both efforts both times. These tasks are short and pass after one fix, so the score does not separate the paths. The sections below show how the agents got there.

### What V7 added

- **Multi-file preflight.** In an audit run, a match in the second file failed on two trailing spaces. The first file had already changed and the program exited with code 1. V7 adds `check: true` to `pc_edit`. It runs the same version check and edit algorithm without writing the file or reserving the operation ID. Ilson advises the agent to check every file and apply the edits only if all checks pass. A passed check does not make the writes atomic. [How agents use it](agent.md#check-related-edits-before-writing)
- **Finished command results.** When the exit code and the last output page are known, the agent does not need to fetch the result again. In a local V6 run the agent fetched a complete result twice more. Neither local V7 run did.
- **PowerShell output.** Ilson now asks PowerShell 7 for plain text. Retries, exit codes, Korean text and emoji were tested. Windows PowerShell 5.1 can still return XML errors.

### Checking before the first save

The first Dot V7 runs reported the older tool descriptions. Its direct `pc_edit` had no `check` field, although the help inside `pc_code` did. After the workspace tools were refreshed, new Dot sessions saw the field and the new guidance. The task instructions were identical apart from IDs and folders. Neither run asked for a preflight.

| Task | Effort | Files checked before the first save | Reads of saved files | Test exit codes |
|---|---|---:|---:|---|
| Path selector | High | 0 → 3 | 0 → 0 | 1, 1, 0 → 1, 0 |
| Path selector | Max | 3 → 3 | 3 → 3 | 1, 1, 0 → 1, 0 |
| UTF-8 job log | High | single file | 0 → 0 | 1, 0 → 1, 0 |
| UTF-8 job log | Max | single file | 1 → 1 | 1, 0 → 1, 0 |
| Three-file change | High | 0 → 3 | 0 → 3 | 0 → 0 |
| Three-file change | Max | 0 → 3 | 3 → 6 | 0 → 0 |

Values read before → after the refresh. Before, one of four multi-file runs checked every target before its first save. After, all four did. Local Codex + Ilson V7 also checked all three files in both multi-file tasks. Before the refresh, the Max path selector run checked five times, twice after its first save.

The refresh changed the `check` field, the preflight description, the result fetch rule and the verification guidance at once, and the worker sessions were new. The cause is not isolated, and one run per cell gives no rate.

### Reads after saving and tests

- **Reading is not testing.** After the refresh, Dot High read saved files 3 times and Max 10 times. Local Codex High with Ilson V7 read them 3 times. High and Max ran the same number of tests on each task. Max read more without testing more. A read alone shows no defect found or fixed.
- **Fewer repeat fetches.** Dot Max fetched the job log test result with `pc_job` twice before the refresh and not at all after. Whether the earlier fetches were needed is unknown.
- **A skipped step.** Before the refresh, both efforts added new path selector regression tests first and watched them fail, which gives exit codes 1, 1, 0. After it, they saved the tests with the fix and skipped that step. Reverting either the wildcard fix or the Windows path fix in the submissions makes the new tests fail, so the tests do cover the fixes.
- **Long tests.** In the three-file task every agent waited for the build and the 32-second suite to finish. Every submitted file matched its hash at the last passing test. Local Codex got a running status from `pc_exec` and collected exit code 0 with `pc_job`.

### Extended checks on Dot submissions

After grading, only the Dot V7 submissions from after the refresh ran through a generated set outside the fixed checks. It has 80 path separator and Unicode cases, 144 UTF-8 cut positions with split input and 160 unit string and consumer cases. The starting code failed 22, 24 and 96 of them. Dot High and Max each passed all 384. Local Codex submissions were not run through this set. The cases are combinations of the same rules, not 384 independent tasks.

Two inputs outside the 12 fixed checks, `parseSize(null)` and `parseSize(7)`, split the efforts. After the refresh, High returns `null` and Max throws `TypeError`. Before it, the behavior was reversed. The original code assumes a string. If invalid input should include non-strings, the Max submission from after the refresh misses that requirement. Both handle invalid strings and mixed-case units. The assigned checks did not catch this difference.

### Coding limits

- The tasks are short and pass after one fix. Recovery after repeated failures and long autonomous work were not tested.
- Excluded from the scores: three local Codex configuration diagnostics, runs blocked by approval settings that were repeated on fresh copies after the settings were fixed, and two intermediate V7 wording runs.
- An automated integration test covers recovery after a worker restart. It tests Ilson. It does not show an agent handling a failure on its own.
- Local Codex reached 42/42 with its own tools and with Ilson. This gives no evidence that the tool engine is the bottleneck, and it does not isolate the engine's effect either.

## SVG

The SVG task measures the verification loop: whether an agent renders its work, looks at it, fixes what it sees and looks again. It does not score drawing quality. Every run got the same English request for one 1200×900 static SVG: a pelican riding a bicycle on a bright seaside promenade, with the whole pelican and both wheels in view.

### Dot and local Codex with V6 guidance

**Setup.** Each environment received the task once per setting, with the V6 verification guidance pasted into the task by hand. The server in use predated automatic insertion, so these runs say nothing about the effect of the harness switch. The settings were low, medium, high, xhigh and persistent. Max was not run. [Local Codex’s effort ranking](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/model_catalog_settings.rs#L73-L83) excludes persistent, a separate mode for long-running tasks. We could not verify how Dot implements it. The local renderer also used a fixed center detail. Local Codex temporarily changed the position and scale in the SVG to inspect other regions and received render measurements. Dot called a viewer script from `pc_code`. It returned an overview of the latest file and a fixed 384×384 center detail that the PC prepared with the same renderer.

| Setting | Local image responses | Local follow-ups with a new render | Dot image responses | Dot follow-ups with a new render |
|---|---:|---:|---:|---:|
| low | 2 | 1 | 1 | 0 |
| medium | 1 | 0 | 1 | 0 |
| high | 4 | 2 | 2 | 1 |
| xhigh | 12 | 8 | 4 | 3 |
| persistent | 21 | 18 | 4 | 3 |

**Read the follow-up columns with care.** A follow-up counts once when it carries at least one full-render hash not seen before. Moving or scaling the same drawing creates a new hash, and so does a diagnostic view without the background. An audit regrouped the xhigh and persistent runs:

| Run | As counted | Same drawing at another position or scale merged | Views without background also split out | Drawing changes kept in the final file |
|---|---:|---:|---:|---:|
| Local xhigh | 8 | 5 | 4 | 3 |
| Dot xhigh | 3 | 3 | 3 | 3 |
| Local persistent | 18 | 12 | 11 | 8 |
| Dot persistent | 3 | 3 | 3 | 2 |

The last column counts changes after the first full scene that survive in the final file. A reviewer chose the first full scene. Every column includes drawing still in progress, and none counts fixed defects. An earlier report called the first column re-checks after a fix. That was inaccurate.

**What worked.** All ten final SVGs passed a static check. Each re-rendered to the same PNG hash as the agent's last view and shows the pelican and both wheels. Both environments edited after looking. Dot xhigh moved the crank end, pedal and foot together and asked for a new render. Local persistent pulled four decorative lines back inside the frame outline. Their farthest ends moved from about 14.9 px off the frame centerline to about 6.6 px, inside the 11.5 px half-width. It then rendered the same four regions before and after the change. Dot's 12 viewer requests were replayed on a V6 test server with the harness on and with it off. All 48 images returned by the tool matched the recorded hashes.

**Where Dot fell short.** At the higher settings Dot did not reach the depth of self-verification that local Codex showed. Local Codex made 8 follow-ups at xhigh and 18 in persistent mode. Dot made 3 in each run. In the last two drawings, 49.2% of the canvas was visible at 1× scale or more in both versions for local persistent. For Dot it was 13.7%, the fixed center detail. At 0.5× both runs covered the whole canvas, so Dot did see the full scene. Cut at Dot's finish at about 559 seconds, the persistent follow-ups were 4 local and 3 Dot. Local Codex made 14 more after that point. Acceptance at Codex level is on hold.

**What stays open.** The viewers differed: Dot saw the latest file through a fixed center, while local Codex could choose its views. Dot's runtime effort was not confirmed. A delivered image does not show what the model noticed. Dot may also have stopped because its drawing was already good enough. One easy task cannot show that Dot is worse, equal or limited by its platform.

### API runner: Ilson or direct functions

**Setup.** The API runner gave the same model two separate conversations at a fixed xhigh effort, with parallel tool calls and response storage off. The V6 guidance appeared once in each arm's tool descriptions. There was no fixed check count, no automatic review and no extra human message. Neither conversation saw the other's work.

- **API + Ilson** used a temporary local server of the V6 test build. It exposed `pc_code`, `pc_read`, `pc_write` and `pc_edit` on a scratch folder, without command execution. After each save the PC prepared an overview and the fixed center detail. The model received them only by calling the viewer from `pc_code`.
- **API + direct functions** used local Node functions to read, write and edit one file. `render_svg` returns an overview, one detail region of up to 384×384 that the model chooses and render measurements. The default region matches the Ilson arm. These functions do not use Ilson.

| Measure | API + Ilson V6 | API + direct functions |
|---|---:|---:|
| API responses | 32 | 28 |
| Direct tool requests (failed) | 31 (2) | 27 (3) |
| First image response | 406.2 s | 181.2 s |
| First image with pelican and bicycle | 406.2 s | 392.1 s |
| Natural finish | 617.5 s | 590.6 s |
| Distinct saved SVGs | 4 | 6 |
| Responses with images / PNGs | 5 / 10 | 17 / 34 |
| New full drawings after the first image | 3 | 5 |
| Distinct detail regions | 1 | 9 |
| Same coordinates requested again after a change | 3 | 8 |
| Of those, detail actually changed | 2 | 8 |
| Of those, distinct regions | 1 | 4 |
| Output tokens / reasoning tokens | 28,152 / 7,500 | 28,868 / 8,966 |
| Estimated cost | $1.81 | $2.00 |

Costs are estimates from token usage at list prices, not billed amounts.

**What worked.** With a region picker, the model inspected four regions, changed the drawing and requested the same four again. Of the 72,902 changed pixels, 94.8% fell inside them. Its last change of 860 pixels lay entirely inside two regions it requested again. Through Ilson, the model wrote scripts, opened the results and revised three times. It finished with a script that re-read the source to check path arguments, tags, external references and agreement with its generator. That is self-checking beyond images. All 44 PNGs replayed through read-only Ilson `pc_code` matched by SHA-256 at the tool boundary. Both final SVGs passed static checks.

**Where it fell short.** In the Ilson arm, the first fix changed 102,710 pixels and none of them fell inside the fixed center detail. The model still received a full overview each time. After the first full scene both arms received three new drawings. The clearest gap was in which parts the model chose to look at again, not in how often the drawing changed.

**Limits.** The arms differ in several ways at once: script execution, render access, tool description length, returned measurements and file handling. The direct arm's first folder listing failed because the test adapter lacked it, and the read that followed also failed. Both failures stay in the counts. Each arm ran once. This pair does not isolate the effect of one tool, compare with Codex or say anything about the Dot host.

## Next steps

- Start with coding tasks involving edits after a passing check, partially applied changes across files and interrupted work. Check whether the agent can identify the last verified version and resume without running an operation twice.
- For SVG, keep the V6 guidance fixed and switch one function on and off. That function reads a chosen region of a saved version without editing the source, so an agent can compare the same place before and after a change.
- Grade against clean controls and hidden seeded defects. Separate tool changes from guidance changes, and repeat each condition. Do not force a check count at low effort.
- Until then, Codex-level acceptance for autonomous visual verification stays on hold.
