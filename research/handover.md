# Handover: who should check a finished result

**English** | [한국어](handover.ko.md)

[Research](README.md) · [Coding](coding.md) · [3D from drawings](cad.md) · [Drawing](drawing.md) · [Lessons for tool servers](tools.md)

An agent says it is done. Do you accept, ask it to look again, or give the result to someone else? We stored the first result of each run, continued from that same state in several ways and graded both ends.

<picture><source media="(prefers-color-scheme: dark)" srcset="images/second-look-dark.svg"><img src="images/second-look-light.svg" alt="Average loss of the first result, after the same worker looked again and after a new worker took over"></picture>

## A new worker finds more

Dot workers, `gpt-6.2-astra` at high effort, December 24.

| Comparison | Pairs | Better | Worse | p | Loss removed |
|---|---:|---:|---:|---:|---:|
| Same worker looks again, against its first result | 24 | 9 | 2 | 0.069 | 13.6% |
| **New worker takes over, against the first result** | 15 | **10** | **0** | 0.002 | **53.0%** |
| New worker, against the same worker | 15 | 8 | 1 | 0.039 | 45.2% |
| Only 3D: new worker, against the same worker | 10 | 7 | 0 | 0.017 | 68.0% |
| Only coding: new worker, against the same worker | 5 | 1 | 1 | 1.000 | −0.3% |

Loss removed: for assemblies, castings and coding we took the share by which the average loss fell, then averaged the three. The chart above shows the loss itself, so its numbers differ.

**Why the gap in 3D?** A worker that misread a drawing reads it the same way the second time. Three castings were rejected. New workers fixed all three, the same workers none. In coding the usual fault is something left out, and the author can find that too.

The split by kind of task was made after the results were known. Take it as a hint.

### What the new worker is told

It gets the request, the project as it is now and the first report, marked as a claim. It is told to run, measure or look, to keep what is right and to change only what a fault needs. The full text is in [takeover.txt](texts/takeover.txt). It names no number of checks and no checklist.

The pairs above used [second-worker.txt](texts/second-worker.txt), which leaves out the first report. The later runs at max effort used the text with the report.

## The same effect in a local CLI

The same model in the Codex CLI, with only Ilson's tools. All four ways continue from the same first results.

| What follows the first result | Pairs | Better | Worse | p | Loss removed |
|---|---:|---:|---:|---:|---:|
| "If something is left to do, go on" | 27 | 0 | 0 | 1.000 | 0.0% |
| Same worker is told to look again as if someone else had done it | 26 | 9 | 0 | 0.004 | 48.9% |
| New reviewer reports, first worker fixes | 24 | 7 | 0 | 0.015 | 27.6% |
| New worker takes over | 21 | 6 | 0 | 0.034 | 44.7% |

**Asking "is anything left?" changed nothing in 27 of 27 runs.** Being asked to accept the work as if it came from someone else did.

## More handovers bring less

We went on from 13 results until a new worker reported no change, at most six workers in a row.

| Task | 1st | 2nd | 3rd | 4th | 5th | 6th |
|---|---:|---:|---:|---:|---:|---:|
| BenchCAD 1-1 | 0.962 | 0.970 | 0.971 | 0.969 | 0.969 | 0.969 |
| BenchCAD 2-2 | 0.021 | 0.855 | 0.909 | 0.909 | | |
| BenchCAD 3-1 | 0.688 | 0.690 | 0.690 | 0.690 | 0.844 | 0.844 |
| BenchCAD 4-1 | 0.240 | 0.300 | 0.301 | 0.301 | 0.305 | 0.305 |
| BenchCAD 5-1 | 0.955 | 0.982 | 0.982 | | | |
| Three castings | rejected | accepted | accepted | | | |
| Zero2Repo 014, checks missed of 320 | 13 | 13 | 13 | 13 | 13 | 13 |
| Zero2Repo 041, of 96 | 10 | 8 | 8 | 8 | 8 | 8 |
| Zero2Repo 053, of 46 | 2 | 1 | 1 | 1 | 1 | 0 |
| Zero2Repo 060, of 103 | 32 | 28 | 27 | 27 | 27 | 27 |
| Zero2Repo 064, of 104 | 10 | 9 | 9 | | | |

- The second worker does most of it. The third was better in 2 of 13 results, worse in none (p 0.50).
- Improvement comes late and unevenly. In 3-1 the fifth worker enlarged the original and saw a flat ceiling that four others had missed.
- **"Unchanged" does not mean "correct".** 4-1 ended unchanged at 0.305.
- In coding every new worker reported faults it had reproduced and fixed, but the hidden checks moved only twice after the second worker.

## In 3D work at maximum effort little is left to fix

On December 25 we repeated 3D work at max effort with a picture tool. First results were already good, and a new worker improved 3 of 11, broke none (p 0.25) and took about three quarters of the first worker's time. If time matters more than the last faults, accept a max result directly.

Broad real work was different. In 18 tasks on Ilson and Madang at max effort the new worker corrected something more every time. This comes from sorting reports, not from a grader. [The 18 real tasks](https://github.com/eerraa/madang/blob/main/research/README.md#18-real-tasks-on-our-own-products)

## Written guidance did not show an effect

We wrote several guides on how to work and put them before the request. All of them are in [texts/](texts).

| Guide | Worker | Tasks | Better | Worse | p |
|---|---|---:|---:|---:|---:|
| [Hold the result against the source](texts/g6-hold-against-source.txt) | Dot, high | 21 | 35.7% | 35.7% | 1.0 |
| Same guide | CLI, high | 24 | 21.9% | 9.4% | 0.30 |
| Ilson's short built-in guide | CLI, high | 26 | 19.2% | 25.0% | 0.76 |

To reproduce the percentages from [runs.csv](data/runs.csv), use `step=first` and `effort=high`. Within each worker type, match by `set` and `task`. For Dot, compare batches `dh` and `dl` against `dt` and `dn`. For the local CLI with Ilson tools, compare `g6` or `v17` against `tools`, excluding the four small tasks.

Within each task, pair every guided run with every baseline run, counting assembly differences of at most 0.01 as ties. Average the better and worse percentages across tasks, giving each task equal weight. The three rows contain 23, 52 and 54 run pairs. The analysis script prints the handover comparisons, not the p values in this table.

A longer guide, [whole before report](texts/g11-whole-before-report.txt), looked good in its first five coding tasks at high effort. In a second round one task went from 0 to 26 missed checks with the same text, and at max effort one of two tasks got worse. We took it out of the product.

**Where text did help:** the four [small tasks](tasks/README.md) hide a rule in a project file. Without any text 6 of 11 runs were faultless, with [look closely](texts/g3-look-closely.txt) 11 of 11. The part that mattered was plain: read the project's `AGENTS.md` and the stored data first. Ilson keeps that sentence.

## What we built from it

- [Madang](https://github.com/eerraa/madang) hands a finished edit to a new worker by default. You can choose the same worker, repeated handovers or none.
- No fixed number of checks and no checklist. No rule tied to an effort level.
- Guides that did not measurably help were removed.
