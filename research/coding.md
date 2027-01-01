# Coding from a specification

**English** | [한국어](coding.ko.md)

[Research](README.md) · [Handover](handover.md) · [3D from drawings](cad.md) · [Drawing](drawing.md) · [Lessons for tool servers](tools.md)

[Zero2Repo](https://github.com/Gradient-Data/Zero2Repo) gives a worker two documents, a product description and an interface contract, and an empty folder. Hidden tests then check whether the library or program does what the documents say. We used nine tasks in Python, C, Go, Rust and JavaScript with 46 to 476 tests each.

The Dot workers edited files on a Windows PC through Ilson and ran builds and tests in a Linux container without network.

<picture><source media="(prefers-color-scheme: dark)" srcset="images/coding-dark.svg"><img src="images/coding-light.svg" alt="Share of hidden checks missed in each finished run, by effort and with or without a written guide"></picture>

## Hidden checks missed by the first report

The `gpt-6.2-astra` run records span December 24 and 25. Two numbers in a cell are two separate runs. The last row averages each finished run’s fraction of missed checks on 034, 041, 046, 060, 062 and 064. The four columns contain 7, 9, 7 and 2 finished runs, respectively; they are not six matched pairs.

| Task (checks) | Request only, high | [Guide](texts/g11-whole-before-report.txt), high | Request only, max | Guide, max |
|---|---:|---:|---:|---:|
| 006 (476) | | 0 | | |
| 014 (320) | stopped | stopped | | |
| 034 (115) | 6, 7 | 6 | 3, 3 | |
| 041 (96) | 25, 6 | 11, 11 | 4 | 4 |
| 046 (109) | stopped | 7 | 3 | |
| 053 (46) | | 1 | | |
| 060 (103) | 23 | 0, 26 | 2 | |
| 062 (99) | 71, stopped | 1, 4 | 3, stopped | 16 |
| 064 (104) | 7 | 2 | 3 | |
| **Average share missed on the six repeated tasks** | **20.6%** | **7.4%** | **2.9%** | **10.2%** |

- **Max with nothing but the request was the steadiest.** Seven finished runs missed 2 to 4 checks each. Among the request-only runs in the last row, mean elapsed time was 1,387 seconds at max and 1,330 at high (seven runs each, not matched by task).
- **One run says little.** The same request at the same effort missed 25 checks and then 6.
- **Counts exaggerate.** In 060 a single cause failed 21 of the 23 missed checks, and in the other run a macro that called a closure without brackets failed all 26. In 062 one helper in the wrong file kept two test groups from building.
- Stopped runs are listed with their reason in [data/stopped.csv](data/stopped.csv).

## Why checks were missed

We took only the checks that a Dot missed and the same model on this PC had passed, and read the code, the documents and the failure logs of those four tasks.

| Cause | Without guide, high (causes / checks) | With guide, high | Request only, max |
|---|---:|---:|---:|
| In the document, no trace in the work | 9 / 13 | 2 / 2 | 0 |
| Knowingly made smaller | 12 / 44 | 0 | 0 |
| Built, but wrong in ordinary use | 12 / 22 | 3 / 3 | 0 |
| The document does not say | 3 / 4 | 1 / 1 | 0 |
| Unknown | 1 / 1 | 0 | 0 |

- **At high effort the largest loss was knowingly unfinished work**, and the workers said so in their own reports. Nearly all of it was one task.
- **What stayed was in parts the worker believed finished.** The rule had been built around its easiest example: `case 1:` worked and a range did not.
- More self-written tests did not mean fewer misses. In 041 a worker with 784 lines of tests missed 9 checks, one with 170 lines missed 10.
- Runs without a guide were chosen for reading because they were bad, so the first column looks worse than an average run.

## Real bugs in real repositories

[MergeReady-Bench](https://huggingface.co/datasets/relai-ai/mergeready-bench) takes bugs and feature requests from projects such as ripgrep, black, vite and pydantic. A result passes only if the hidden tests, the existing tests, the build, formatting and lint all pass and nothing outside the request changed.

The local CLI with Ilson's tools at high effort passed 18 of 20 runs, two on each of ten tasks. Both misses were the fzf task. We used this set to see whether a harness spoils work that is already good, and stopped when it showed no room to improve.

## Use it

- Give a long specification to one worker at maximum effort and let it finish.
- At lower effort, have a [new worker take over](handover.md).
- Write the parts you cannot do without into the request. Workers cut knowingly, and they tell you if you read the report.

[All runs](data/runs.csv) · [Earlier coding experiments](december-16.md#coding)
