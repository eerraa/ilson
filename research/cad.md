# 3D parts from engineering drawings

**English** | [한국어](cad.ko.md)

[Research](README.md) · [Handover](handover.md) · [Coding](coding.md) · [Drawing](drawing.md) · [Lessons for tool servers](tools.md)

A worker gets drawing sheets as images and writes a program that builds the solid. It never sees the reference. Grading compares volumes, sections and positions, so a wrong reading of one view shows up at once.

<img src="images/cad-gallery.webp" alt="Twelve models built by Dot workers: lathe chuck, linear drive, cylinder unit, ammonia cylinder, roller headstock, pump body, mounting frame, two fastener cams, milling machine knee, steam chest and belt conveyor">

*Results of ChatGPT Dot workers at max effort, exported as STEP and rendered with [Blender Render Workbench](https://github.com/eerraa/blender-render-workbench). Colours were added for the picture. The cylinder unit, the conveyor and the linear drive contain purchased parts that the task supplies as models.*

## Results at max effort

Dot workers through Ilson, `gpt-6.2-astra`, December 25. The new worker took over the finished result without knowing how it was made.

| Model | Benchmark | First result, high, December 24 | First result, max | Time | After a new worker |
|---|---|---:|---:|---:|---:|
| Mounting frame | BenchCAD 1-1 | 0.962 | **0.995** | 17 min | stopped |
| Linear drive | BenchCAD 5-1 | 0.955 | **0.990** | 13 min | 0.990 |
| Cylinder unit | BenchCAD 2-1 | 0.914 | **0.974** | 12 min | 0.974 |
| Belt conveyor | BenchCAD 2-2 | 0.021 | **0.961** | 13 min | 0.961 |
| Fastener cam, long | BenchCAD 3-2 | 0.797 | **0.957** | 21 min | 0.976 |
| Fastener cam | BenchCAD 3-1 | 0.688 | **0.891** | 21 min | 0.902 |
| Lathe chuck | BenchCAD 4-1 | 0.240 | **0.361** | 17 min | 0.378 |
| Pump body | CADAgentBench | rejected | **accepted** | 6 min | accepted |
| Steam chest | CADAgentBench | rejected | **accepted** | 9 min | accepted |
| Ammonia cylinder | CADAgentBench | | **accepted** | 9 min | accepted |
| Milling machine knee | CADAgentBench | rejected | **accepted** | 7 min | accepted |
| Roller headstock | CADAgentBench | accepted | **accepted** | 9 min | accepted |

<picture><source media="(prefers-color-scheme: dark)" srcset="images/cad-dark.svg"><img src="images/cad-light.svg" alt="Scores of seven BenchCAD models at high and at max effort"></picture>

- **A BenchCAD score of 1 is a perfect match.** A casting is accepted only if volume, surface, inertia, centre of mass, projections and sections all agree to 0.95 and the part is not mirrored.
- **Several things changed between the two days**: effort, a tool for enlarging the drawing, fixes to the connection and the ChatGPT account. The gain belongs to all of them together.
- **The chuck is better than its score.** Two jaws and the pinion are compared in their own coordinate frames, which the task does not mention. The assembled shape overlaps the reference by 0.96.

## The same task, twice

| High effort, 0.021 | Max effort, 0.961 |
|---|---|
| ![Belt conveyor with the drive placed wrongly](images/cad-conveyor-high-effort.webp) | ![Belt conveyor with every part in place](images/cad-conveyor.webp) |

At high effort the parts look right, but the assembly stands on end and the motor sits outside the frame. A [new worker](handover.md) brought the first result to 0.855 without any hint.

## What helped

- **A way to enlarge the drawing.** In 3-1 a flat ceiling at the pin was only visible close up. Four workers missed it at the whole-sheet size.
- **A clear refusal.** On the first day eight new workers called the picture tool with the wrong argument name. The answer was "request failed". Three of them gave up and worked without seeing the drawing. Ilson now says what does not fit and that nothing was called.
- **A new pair of eyes at high effort.** It fixed all three rejected castings. The first worker, asked to look again, fixed none.
- **Text did not help.** With a guide to hold the result against the drawing, better and worse were 30% each over 15 tasks.

## A look at some parts

| | | |
|---|---|---|
| ![Linear drive](images/cad-linear-drive.webp) | ![Lathe chuck](images/cad-chuck.webp) | ![Cylinder unit](images/cad-cylinder-unit.webp) |
| ![Steam chest](images/cad-steam-chest.webp) | ![Pump body](images/cad-pump-body.webp) | ![Mounting frame](images/cad-mounting-frame.webp) |

## Limits

Seven assemblies and fifteen castings, most of them once per condition. The first results at max were so good that small differences cannot be seen with them. One assembly was read wrongly by the scorer because its surface had a small gap. We recomputed the three results concerned from exact volumes and marked them in the [data](data/runs.csv).

Tasks: [BenchCAD 2](https://github.com/BenchCAD-org/benchcad-2), [CADAgentBench](https://github.com/cadagentbench/cadagentbench) (CC BY 4.0)
