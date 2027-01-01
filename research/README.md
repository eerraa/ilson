# Research

**English** | [한국어](README.ko.md)

[Ilson](../README.md) · [Handover](handover.md) · [Coding](coding.md) · [3D from drawings](cad.md) · [Drawing](drawing.md) · [Lessons for tool servers](tools.md) · [Own tasks](tasks/README.md)

How do you get good work out of an agent that reaches your PC only through tools? In December 2026 we ran **493 graded results** and 145 drawings to find out. This folder holds the tables, the prompts, the pictures and a script that recomputes the comparisons. Reuse them, check them or prove us wrong.

**This is the record of experiments made while designing Ilson, not a score of the current version.** Most coding, 3D and handover grades come from Ilson as it was on December 24 and 25. Tool answers, hints and the protocol have changed since, and the same grading was not repeated.

<a href="cad.md"><img src="images/cad-gallery.webp" alt="Twelve models that ChatGPT Dot workers built from engineering drawings through Ilson, rendered in Blender"></a>

*Built by ChatGPT Dot workers through Ilson from 2D engineering drawings. [How they scored](cad.md)*

## What we found

| Question | Answer | Evidence |
|---|---|---|
| Who should check a finished result? | A **new** worker that has not seen how it was made. Measured loss fell by 53% across 15 pairs and none scored worse. In 24 pairs where the same worker looked again, loss fell by 14%. | [Handover](handover.md) |
| Does written guidance on how to work make results better? | Not measurably on large tasks. Better and worse cancelled out exactly over 21 tasks, 35.7% each. | [Handover](handover.md#written-guidance-did-not-show-an-effect) |
| What made results even when coding from a long specification? | With only the request, seven finished max-effort runs missed 2 to 4 hidden checks each. Seven high-effort runs missed 6 to 71. | [Coding](coding.md) |
| Can a chat agent build 3D parts from a drawing? | Yes. At maximum effort with a picture tool all five castings were accepted, and six of seven models scored 0.89 or more. | [3D from drawings](cad.md) |
| What silently ruins small jobs? | In the comparison, the first worker was right in 4 of 18 runs with the narrow wording and 16 of 17 with the broader wording. After release the broader wording gave 5 of 6. | [Lessons for tool servers](tools.md#name-what-may-be-read) |
| Does an agent see why a tool refused? | It depends on where the reason stands. With the reason in the structured field, 4 of 4 runs recognised it. Without it, none did. | [Lessons for tool servers](tools.md) |

## Data

| File | Content |
|---|---|
| [data/runs.csv](data/runs.csv) | 493 completed grades for 45 distinct (`set`, `task`) pairs, including repeats and handovers. Rows give the worker, effort, condition, step, seconds, scores and hidden checks missed. |
| [data/drawings.csv](data/drawings.csv) | 109 drawings by seven models: looks at the picture, enlarged looks, versions, blind marks for finish |
| [data/scope.csv](data/scope.csv) | The two permission sentences, 41 small jobs |
| [data/concurrency.csv](data/concurrency.csv) | Ten and 24 workers on one Ilson process |
| [data/real-tasks.csv](data/real-tasks.csv) | What the new worker corrected in 18 real tasks and three small jobs, sorted from reports and not graded |
| [data/stopped.csv](data/stopped.csv) | Seven runs that stopped before reporting, with the reason and any available grade. These are outside the 493 and excluded from comparisons. |
| [texts/](texts) | The exact guidance and handover texts |
| [svg/](svg) | 145 original drawings |
| [tasks/](tasks/README.md) | Four small tasks of our own with graders, correct answers and wrong answers |

```sh
node research/analyse.mjs
```

Run the command from the repository root with Node.js 24; no packages or network are required. It reads only [runs.csv](data/runs.csv) and prints six sections on handovers, coding, 3D and the four small tasks. Drawing, permission and concurrency measurements are in separate tables. Blank measurement cells are missing or not applicable, not zero.

For example, reproduce the permission counts in PowerShell from the same folder. Sum the runs, not the rows: each row is a group of jobs. Do not mix the comparison and post-release phases.

```powershell
Import-Csv research/data/scope.csv | Group-Object sentence,phase | ForEach-Object {
  $right = ($_.Group | Measure-Object first_worker_right -Sum).Sum
  $runs = ($_.Group | Measure-Object runs -Sum).Sum
  '{0}: {1}/{2}' -f $_.Name,$right,$runs
}
```

### Columns of the run table

- `worker`: **ChatGPT Dot + Ilson** is a background worker of ChatGPT that reaches the PC through Ilson. **Codex CLI model + Ilson tools** is the same model in the local Codex CLI with its own tools off and only Ilson's on. **Codex CLI** uses its own tools.
- `condition`: `request-only` for a Dot and `tools-only` for the CLI mean no added text. `guide-g6` refers to [the source-checking guide](texts/g6-hold-against-source.txt). `send-back-once` returns the first report to the worker with the text in `recheck-by-hand-in.txt`.
- `step`: `first` is the first report. Later steps start from a stored earlier result, so they can be compared in pairs.
- `loss`: 0 is perfect. For Zero2Repo it is the share of hidden checks missed; for BenchCAD it is 1 minus the score. CADAgentBench, MergeReady-Bench and the small tasks use 0 for pass, 1 for fail.
- Within one worker type, match `set`, `task`, `batch`, `effort` and `sample` across steps; `task` alone does not identify a pair. The handover comparisons count an assembly difference of at most 0.01 as a tie. “Loss removed” averages the relative decrease in mean loss for each task family with nonzero initial loss; it is not the percentage of tasks fixed.

## Method

- **Programs grade, not opinions.** Coding ran hidden tests in a Linux container without network. 3D used each benchmark's own scorer. Only the finish of drawings was judged by a model, blind.
- **Every grader was tried first.** It had to accept the correct answer and reject the untouched project.
- **Rules came before results.** What counts as better was written down before the results were seen. A result is better only if its score is. For handovers, the analysis script estimates the p values with 20,000 random sign flips of paired wins and losses. The [written-guidance comparison](handover.md#written-guidance-did-not-show-an-effect) averages within-task percentages instead.
- **Bad results stay in.** Nothing was rerun because it looked bad. Runs were void only when the environment failed.
- **Conditions were not always interleaved.** The same task used the same grader, but the 3D first reports at high effort are dated December 24 and those at max effort December 25. The tools and account also changed; [that comparison](cad.md#results-at-max-effort) does not isolate effort.

## Limits

- Most cells hold one run. The spread between two identical runs can be large: the same request missed 25 and 6 checks on the same task. Read single cells as examples and only the paired comparisons as evidence.
- The model was `gpt-6.2-astra` unless a table says otherwise. Effort is what was requested. A chat host does not show what it applied.
- Batches grew while results came in, so the p values are approximate.
- The Dot and the local CLI differ in host, system prompt and context handling. We do not claim that they are equal.

## Sources and licences

- [Zero2Repo](https://github.com/Gradient-Data/Zero2Repo) ([paper](https://arxiv.org/abs/2609.38269)), Apache-2.0
- [BenchCAD 2](https://github.com/BenchCAD-org/benchcad-2). We publish scores and pictures of what our workers built, not the task files.
- [CADAgentBench](https://github.com/cadagentbench/cadagentbench), tasks CC BY 4.0. Its authors ask that evaluation data stay out of training sets, so we publish no task files either.
- [MergeReady-Bench](https://huggingface.co/datasets/relai-ai/mergeready-bench) ([paper](https://arxiv.org/abs/2612.02506)), Apache-2.0

Our own tables, pictures, prompts and tasks may be used freely with a link to this repository.

[Earlier experiments up to December 16](december-16.md)
