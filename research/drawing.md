# Drawing: does an agent look at its own picture?

**English** | [한국어](drawing.ko.md)

[Research](README.md) · [Handover](handover.md) · [Coding](coding.md) · [3D from drawings](cad.md) · [Lessons for tool servers](tools.md)

One request, many agents: *an original SVG of a pelican riding a bicycle along a seaside promenade in bright daylight.* A picture is easy to judge at a glance and hard to get right without looking at it, so it shows whether an agent renders its work, sees a fault and fixes it.

<img src="images/drawing-models.webp" alt="Eight pelicans on bicycles by seven models">

*High effort through Ilson, from left to right. Top: gpt-6-astra, gpt-6-sol, gpt-6.1-sol, gpt-6.1-terra. Bottom: gpt-6.2-sol, gpt-6.2-astra, gpt-6.3-astra, and gpt-6.3-astra with Codex's own tools. The first of each series, not the best.*

## Seven models, December 24

To reproduce this table from [drawings.csv](data/drawings.csv), keep `effort=high` and only `condition=built-in-guide` (Ilson) or `condition=codex-cli` (Codex CLI). Within each model and condition, count the drawings and average `seconds` and `views`. A look is one image returned to the model.

| Model | Tools | Drawings | Seconds | Looks |
|---|---|---:|---:|---:|
| gpt-6-astra | Ilson | 5 | 187 | 2.2 |
| gpt-6-sol | Ilson | 5 | 189 | 2.2 |
| gpt-6.1-sol | Ilson | 5 | 189 | 2.0 |
| gpt-6.1-terra | Ilson | 5 | 79 | 1.0 |
| gpt-6.2-sol | Ilson | 6 | 296 | 3.2 |
| gpt-6.2-astra | Ilson | 6 | 181 | 2.8 |
| gpt-6.2-astra | Codex CLI | 6 | 248 | 2.5 |
| gpt-6.3-astra | Ilson | 3 | 689 | 11.0 |
| gpt-6.3-astra | Codex CLI | 3 | 612 | 20.0 |

- **How often an agent looks belongs to the model far more than to the tools.** The same model looked about as often through Ilson as with its own tools, until version 6.3, where Codex's own viewer was used more.
- **Effort matters next.** gpt-6.2-astra went from 65 seconds and 1.3 looks at low to 349 seconds and 4.3 looks at xhigh.

### Does guidance improve the picture?

Another model graded the gpt-6.2-astra pictures blind, from 1 to 10 for finish. Group by `condition` and `effort` and average the nonempty `blind_polish_mean` values, giving each picture equal weight even when `blind_votes` differs.

| Text | High (6 each, first row 3) | Xhigh (3 each) |
|---|---:|---:|
| [Working guide](texts/g2-working-guide.txt) | 7.89 | 9.11 |
| None | 8.21 | 9.44 |
| Ilson's short built-in guide | 8.54 | 9.00 |
| [Look closely](texts/g3-look-closely.txt) | 8.71 | 9.78 |
| [Built-in guide plus rules](texts/g5-present-plus-rules.txt) | 8.96 | |
| Codex CLI with its own tools | 9.10 | 9.67 |

The guide that asks for a close look raised the number of looks at high effort from 1.2 to 6.3. The marks rose far less, and with six pictures the differences are within chance. All 109 drawings are in [svg/2026-12-24](svg/2026-12-24) and their measurements in [drawings.csv](data/drawings.csv).

## Three environments, December 17

gpt-6.3-astra drew the same picture 12 times each in Codex, in Pi and as a ChatGPT Dot with Ilson. **All 36 submitted SVGs reproduced the last PNG of their run**. In 35 of them the agent also reported the code shown in that picture, so it had really received the image.

Since about December 18 a Dot no longer starts gpt-6.3-astra workers, so the Dot drawings cannot be made again today.

<img src="images/drawing-dot.webp" alt="Eight pelicans by a ChatGPT Dot at rising effort">

*ChatGPT Dot with Ilson. Top: low, medium, high, xhigh. Bottom: max twice, persistent twice.*

| Low to max, 10 runs each | Codex | Pi | Dot + Ilson |
|---|---:|---:|---:|
| Average seconds | 500.5 | 497.9 | 425.0 |
| Rechecks after a change, total | 25 | 20 | 14 |

The Dot finished sooner and looked again less often. The counts do not rate the pictures. Open them and judge for yourself.

### Every run

Each entry shows **seconds · renders · rechecks after changes · matching code pairs**. Select a time to open the drawing.

| Requested effort | Codex | Pi | Dot + Ilson |
|---|---:|---:|---:|
| Low 1 | [106.9](svg/2026-12-17/codex-low-1.svg) · 3 · 2 · 2 | [100.0](svg/2026-12-17/pi-low-1.svg) · 2 · 1 · 2 | [108.1](svg/2026-12-17/dot-low-1.svg) · 2 · 1 · 2 |
| Low 2 | [101.4](svg/2026-12-17/codex-low-2.svg) · 2 · 1 · 2 | [86.3](svg/2026-12-17/pi-low-2.svg) · 2 · 1 · 2 | [126.8](svg/2026-12-17/dot-low-2.svg) · 2 · 1 · 2 |
| Medium 1 | [168.2](svg/2026-12-17/codex-medium-1.svg) · 3 · 1 · 3 | [163.4](svg/2026-12-17/pi-medium-1.svg) · 2 · 1 · 2 | [172.2](svg/2026-12-17/dot-medium-1.svg) · 2 · 1 · 2 |
| Medium 2 | [153.3](svg/2026-12-17/codex-medium-2.svg) · 2 · 1 · 2 | [154.8](svg/2026-12-17/pi-medium-2.svg) · 2 · 1 · 2 | [151.9](svg/2026-12-17/dot-medium-2.svg) · 2 · 1 · 2 |
| High 1 | [515.6](svg/2026-12-17/codex-high-1.svg) · 5 · 3 · 4 | [436.7](svg/2026-12-17/pi-high-1.svg) · 3 · 2 · 2 | [373.2](svg/2026-12-17/dot-high-1.svg) · 2 · 1 · 2 |
| High 2 | [471.5](svg/2026-12-17/codex-high-2.svg) · 6 · 3 · 4 | [390.1](svg/2026-12-17/pi-high-2.svg) · 4 · 2 · 4 | [503.0](svg/2026-12-17/dot-high-2.svg) · 5 · 2 · 5 |
| XHigh 1 | [748.5](svg/2026-12-17/codex-xhigh-1.svg) · 7 · 4 · 7 | [901.2](svg/2026-12-17/pi-xhigh-1.svg) · 9 · 3 · 8 | [502.2](svg/2026-12-17/dot-xhigh-1.svg) · 4 · 1 · 3 |
| XHigh 2 | [875.0](svg/2026-12-17/codex-xhigh-2.svg) · 5 · 4 · 4 | [745.9](svg/2026-12-17/pi-xhigh-2.svg) · 4 · 2 · 4 | [634.5](svg/2026-12-17/dot-xhigh-2.svg) · 5 · 2 · 4 |
| Max 1 | [912.6](svg/2026-12-17/codex-max-1.svg) · 6 · 3 · 6 | [1002.3](svg/2026-12-17/pi-max-1.svg) · 8 · 2 · 7 | [868.8](svg/2026-12-17/dot-max-1.svg) · 5 · 2 · 4 |
| Max 2 | [952.1](svg/2026-12-17/codex-max-2.svg) · 7 · 3 · 7 | [998.2](svg/2026-12-17/pi-max-2.svg) · 6 · 5 · 6 | [809.7](svg/2026-12-17/dot-max-2.svg) · 3 · 2 · 3 |
| Persistent 1 | [1034.3](svg/2026-12-17/codex-persistent-1.svg) · 10 · 4 · 8 | Unsupported | [733.0](svg/2026-12-17/dot-persistent-1.svg) · 5 · 2 · 5 |
| Persistent 2 | [956.0](svg/2026-12-17/codex-persistent-2.svg) · 12 · 2 · 7 | Unsupported | [901.2](svg/2026-12-17/dot-persistent-2.svg) · 7 · 2 · 7 |
| Max + Persistent¹ 1 | — | [817.1](svg/2026-12-17/pi-persistent-1.svg) · 5 · 2 · 4 | — |
| Max + Persistent¹ 2 | — | [854.0](svg/2026-12-17/pi-persistent-2.svg) · 4 · 2 · 4 | — |

¹ Stock Pi has no Persistent setting. We ran two separate Max trials with only Ilson’s persistence guidance added. The illustration benchmark excludes Ultra.

The first render sets the baseline. A recheck counts when a later full PNG hash is new. Zooming in again on the same image only increases the render count. We compared each random pair of numbers below the overview and 384-pixel crop with the final answer. A missing or mistyped number does not erase the render.

Codex and Pi times run from start to finish. Dot times run from dispatch to the linked completion report. They include waiting and communication. Dot used approved save, edit and render tools in an Ilson Pi session. We requested no further turns after the first completion report. Effort is requested. Dot’s effective setting was unavailable. Each condition has two samples. See the [shared brief and per-run data](svg/2026-12-17/results.json) for view records and final file matches.

<details>

<summary>View all 36 original SVGs</summary>

| Codex Low #1 | Pi Low #1 | Dot + Ilson Low #1 |
|---|---|---|
| ![Codex Low #1](svg/2026-12-17/codex-low-1.svg) | ![Pi Low #1](svg/2026-12-17/pi-low-1.svg) | ![Dot + Ilson Low #1](svg/2026-12-17/dot-low-1.svg) |

| Codex Low #2 | Pi Low #2 | Dot + Ilson Low #2 |
|---|---|---|
| ![Codex Low #2](svg/2026-12-17/codex-low-2.svg) | ![Pi Low #2](svg/2026-12-17/pi-low-2.svg) | ![Dot + Ilson Low #2](svg/2026-12-17/dot-low-2.svg) |

| Codex Medium #1 | Pi Medium #1 | Dot + Ilson Medium #1 |
|---|---|---|
| ![Codex Medium #1](svg/2026-12-17/codex-medium-1.svg) | ![Pi Medium #1](svg/2026-12-17/pi-medium-1.svg) | ![Dot + Ilson Medium #1](svg/2026-12-17/dot-medium-1.svg) |

| Codex Medium #2 | Pi Medium #2 | Dot + Ilson Medium #2 |
|---|---|---|
| ![Codex Medium #2](svg/2026-12-17/codex-medium-2.svg) | ![Pi Medium #2](svg/2026-12-17/pi-medium-2.svg) | ![Dot + Ilson Medium #2](svg/2026-12-17/dot-medium-2.svg) |

| Codex High #1 | Pi High #1 | Dot + Ilson High #1 |
|---|---|---|
| ![Codex High #1](svg/2026-12-17/codex-high-1.svg) | ![Pi High #1](svg/2026-12-17/pi-high-1.svg) | ![Dot + Ilson High #1](svg/2026-12-17/dot-high-1.svg) |

| Codex High #2 | Pi High #2 | Dot + Ilson High #2 |
|---|---|---|
| ![Codex High #2](svg/2026-12-17/codex-high-2.svg) | ![Pi High #2](svg/2026-12-17/pi-high-2.svg) | ![Dot + Ilson High #2](svg/2026-12-17/dot-high-2.svg) |

| Codex XHigh #1 | Pi XHigh #1 | Dot + Ilson XHigh #1 |
|---|---|---|
| ![Codex XHigh #1](svg/2026-12-17/codex-xhigh-1.svg) | ![Pi XHigh #1](svg/2026-12-17/pi-xhigh-1.svg) | ![Dot + Ilson XHigh #1](svg/2026-12-17/dot-xhigh-1.svg) |

| Codex XHigh #2 | Pi XHigh #2 | Dot + Ilson XHigh #2 |
|---|---|---|
| ![Codex XHigh #2](svg/2026-12-17/codex-xhigh-2.svg) | ![Pi XHigh #2](svg/2026-12-17/pi-xhigh-2.svg) | ![Dot + Ilson XHigh #2](svg/2026-12-17/dot-xhigh-2.svg) |

| Codex Max #1 | Pi Max #1 | Dot + Ilson Max #1 |
|---|---|---|
| ![Codex Max #1](svg/2026-12-17/codex-max-1.svg) | ![Pi Max #1](svg/2026-12-17/pi-max-1.svg) | ![Dot + Ilson Max #1](svg/2026-12-17/dot-max-1.svg) |

| Codex Max #2 | Pi Max #2 | Dot + Ilson Max #2 |
|---|---|---|
| ![Codex Max #2](svg/2026-12-17/codex-max-2.svg) | ![Pi Max #2](svg/2026-12-17/pi-max-2.svg) | ![Dot + Ilson Max #2](svg/2026-12-17/dot-max-2.svg) |

| Codex Persistent #1 | Pi Max + Persistent #1 | Dot + Ilson Persistent #1 |
|---|---|---|
| ![Codex Persistent #1](svg/2026-12-17/codex-persistent-1.svg) | ![Pi Max + Persistent #1](svg/2026-12-17/pi-persistent-1.svg) | ![Dot + Ilson Persistent #1](svg/2026-12-17/dot-persistent-1.svg) |

| Codex Persistent #2 | Pi Max + Persistent #2 | Dot + Ilson Persistent #2 |
|---|---|---|
| ![Codex Persistent #2](svg/2026-12-17/codex-persistent-2.svg) | ![Pi Max + Persistent #2](svg/2026-12-17/pi-persistent-2.svg) | ![Dot + Ilson Persistent #2](svg/2026-12-17/dot-persistent-2.svg) |

</details>
