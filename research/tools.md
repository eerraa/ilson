# Lessons for tool servers

**English** | [한국어](tools.ko.md)

[Research](README.md) · [Handover](handover.md) · [Coding](coding.md) · [3D from drawings](cad.md) · [Drawing](drawing.md)

Ilson is an MCP server that chat agents use to work on a PC. These are the changes that visibly altered what agents did, and the ideas that failed. Most should carry over to other tool servers.

## Name what may be read

A handover sentence told each worker which material was its own. It read like tidy scoping. It cost most of the small jobs.

<picture><source media="(prefers-color-scheme: dark)" srcset="images/scope-dark.svg"><img src="images/scope-light.svg" alt="Jobs solved by the first worker with the old and the new sentence"></picture>

*The broader wording’s 21/23 bar combines the comparison (16/17) and post-release runs (5/6). The narrow wording was tested only in the comparison.*

> **Before** — Tools: file read and edit, and local checks on that material.
>
> **After** — Tools: file read in the whole project, and edits and local checks on that material.

The jobs were small and had known answers. In one, a discount was stored in ten-thousandths, which only a neighbouring file said.

- **At medium and high effort workers stopped.** They needed `AGENTS.md` and it lay outside "that material".
- **At max effort they did not stop. They guessed.** They took the discount for a percentage, did not run the project's tests and reported success. That is harder to notice than a stop.
- **Allowing `AGENTS.md` alone was not enough.** Workers no longer stopped, but still did not look at the neighbouring file.
- **What is not mentioned counts as forbidden.** The next day the same happened to skills and MCP tools the owner had switched on. The sentence listed only files and commands, and workers left the rest alone.

The [41 jobs in the table](data/scope.csv) cover two of the four wordings tried. In the comparison, first workers were right in 4 of 18 runs with the narrow wording and 16 of 17 with the broader wording. The groups are uneven and we selected the best wording, so this is not a controlled effect size.

**The present sentence is broader.** The "after" wording still tied edits to the named material, so a request to remove a feature could leave its callers, tests and manuals behind. Madang now allows reading, edits and checks in the whole project and says to change all that the purpose needs, also beyond the material, and nothing else. It also names Ilson's skills and MCP tools. This wording was not tested on the jobs in the table.

## Give the reason, and put it where the model reads

- **Structured field.** Four workers saw a failure whose reason was only in the text part of the answer. None recognised it. With the reason in the structured field too, 4 of 4 did.
- **"Request failed" ends attempts.** After a wrong argument name, three of eight workers never tried again. The answer now says what does not fit, that nothing was called and where to look up the name.
- **Say whether anything happened.** After a failure an agent has to know if a retry is safe. Ilson adds one sentence: the tool was not called, or it may already have changed something.
- **Point out stale results.** When a source file changes after a build, the answer to the edit names the build that no longer holds. Both workers that saw the note built again.

## Show what exists

- Workers did not use a skill they did not know about. The names and one-line descriptions of the switched-on skills now stand in the tool description, at most about 1,500 characters.
- **ChatGPT keeps the tool descriptions from the last refresh.** Before a refresh one of four runs used a new `check` field, afterwards four of four.
- A limit of 8 KB on tool input blocked real patches. Input now goes through standard input, up to 1 MiB.

## Let a pointing tool point

An agent that could choose the region to enlarge looked at nine different regions of its drawing. One that always got the same centre looked at one. 94.8% of the pixels it changed lay in regions it looked at again. [Details](december-16.md#svg)

## Many agents, one server

All workers of one Dot share one Ilson process. We ran 10 and then 24 workers against it.

| Test | Before | After |
|---|---|---|
| Long commands started at once | 8 of 10 started | 24 of 24 started |
| New files in the same folder at the same moment | 1 of 10 succeeds | 240 of 240, about 2.2 s for each round of 24 |
| One search that never ends | everyone waits, then times out after 30 s | others are answered within 0.3 s |
| Mixed work for 15 s | 137 commands, 138 with ten separate processes | 179 commands, 133 with 24 separate processes |

- **Wait, do not refuse.** An agent treats "busy" as a fault to work around. A short queue solved it.
- **One process per worker brought no speed.** Isolating the one risky part, a search in a thread of its own, was enough.
- Each line is one measurement on one PC. [Numbers](data/concurrency.csv)

## Tell workers apart

ChatGPT sends the same session value for all workers of a Dot. Another value, `windowId`, differs per worker and stayed the same across a pause in every one of 115 calls. OpenAI does not document it, so Ilson uses it when present and falls back to the session.

## Ideas that failed

| Idea | What happened |
|---|---|
| Trust a passing check as proof | An old build passed, and so did `node --version`. After public tests passed, hidden ones still found 1,008 failures. A check has to belong to the files it is about. |
| Word the request more strongly | 0 of 8 runs found a fault that their tools could not reach. A way to try other input matters more than emphasis. |
| Prescribe a number of checks | Models follow the number, not the need. |
| Long working guides | [No measurable effect](handover.md#written-guidance-did-not-show-an-effect) |
| A report every 60 seconds | Models speak only between tool calls. By our count of 24 long jobs the median gap would be 72 s and the longest 229 s. Showing the log of tool calls is fresher and costs the model nothing. |
