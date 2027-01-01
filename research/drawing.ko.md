# 그림: 에이전트는 자기 그림을 보나요?

[English](drawing.md) | **한국어**

[연구](README.ko.md) · [인계](handover.ko.md) · [코딩](coding.ko.md) · [도면을 3D로](cad.ko.md) · [도구 서버를 만들며 배운 것](tools.ko.md)

여러 에이전트에게 같은 것을 부탁했습니다. *맑은 낮 해변 산책로에서 자전거를 타는 펠리컨을 SVG로 그려 주세요.* 그림은 한눈에 판단할 수 있지만 보지 않고는 제대로 그리기 어렵습니다. 그래서 에이전트가 결과를 렌더하고, 잘못을 보고, 고치는지가 드러납니다.

<img src="images/drawing-models.webp" alt="모델 일곱 가지가 그린 자전거 타는 펠리컨 여덟 장">

*일손을 쓴 high입니다. 윗줄 왼쪽부터 gpt-6-astra, gpt-6-sol, gpt-6.1-sol, gpt-6.1-terra, 아랫줄은 gpt-6.2-sol, gpt-6.2-astra, gpt-6.3-astra, Codex 자체 도구를 쓴 gpt-6.3-astra입니다. 잘된 것을 고르지 않고 묶음마다 첫 번째를 실었습니다.*

## 모델 일곱 가지, 12월 24일

[drawings.csv](data/drawings.csv)에서 `effort=high`이고 `condition=built-in-guide`(일손) 또는 `condition=codex-cli`(Codex CLI)인 행만 남기면 아래 표를 재현할 수 있습니다. 모델과 조건별로 그림 수를 세고 `seconds`와 `views`를 평균하세요. 그림 하나가 모델에게 돌아간 것을 한 번 본 것으로 셉니다.

| 모델 | 도구 | 그림 수 | 초 | 본 횟수 |
|---|---|---:|---:|---:|
| gpt-6-astra | 일손 | 5 | 187 | 2.2 |
| gpt-6-sol | 일손 | 5 | 189 | 2.2 |
| gpt-6.1-sol | 일손 | 5 | 189 | 2.0 |
| gpt-6.1-terra | 일손 | 5 | 79 | 1.0 |
| gpt-6.2-sol | 일손 | 6 | 296 | 3.2 |
| gpt-6.2-astra | 일손 | 6 | 181 | 2.8 |
| gpt-6.2-astra | Codex CLI | 6 | 248 | 2.5 |
| gpt-6.3-astra | 일손 | 3 | 689 | 11.0 |
| gpt-6.3-astra | Codex CLI | 3 | 612 | 20.0 |

- **얼마나 자주 보는지는 도구보다 모델이 정합니다.** 같은 모델은 일손을 쓰든 자체 도구를 쓰든 비슷하게 봤습니다. 6.3만 Codex의 자체 뷰어에서 더 자주 봤습니다.
- **그다음은 추론 강도입니다.** gpt-6.2-astra는 low에서 65초 동안 1.3번, xhigh에서 349초 동안 4.3번 봤습니다.

### 지침을 주면 그림이 나아지나

다른 모델이 gpt-6.2-astra 그림의 출처를 모르는 채 완성도를 1~10으로 매겼습니다. `condition`과 `effort`로 묶고 비어 있지 않은 `blind_polish_mean`의 평균을 내세요. 그림마다 `blind_votes`가 달라도 한 장씩 똑같이 셉니다.

| 글 | high (6장씩, 첫 줄은 3장) | xhigh (3장씩) |
|---|---:|---:|
| [일하는 법](texts/g2-working-guide.txt) | 7.89 | 9.11 |
| 없음 | 8.21 | 9.44 |
| 일손에 든 짧은 안내 | 8.54 | 9.00 |
| [꼼꼼히 보기](texts/g3-look-closely.txt) | 8.71 | 9.78 |
| [짧은 안내에 규칙을 더한 것](texts/g5-present-plus-rules.txt) | 8.96 | |
| 자체 도구를 쓴 Codex CLI | 9.10 | 9.67 |

자세히 보라는 글을 주자 high에서 본 횟수가 1.2번에서 6.3번으로 늘었습니다. 점수는 그만큼 오르지 않았고, 여섯 장으로는 우연과 가를 수 없는 차이입니다. 그림 109장은 [svg/2026-12-24](svg/2026-12-24)에, 측정값은 [drawings.csv](data/drawings.csv)에 있습니다.

## 환경 세 가지, 12월 17일

gpt-6.3-astra가 Codex, Pi, 일손을 쓴 ChatGPT 닷에서 같은 그림을 12번씩 그렸습니다. **제출한 SVG 36개를 다시 렌더하면 모두 그 실행의 마지막 PNG와 같습니다.** 그중 35번은 그 그림에 적힌 확인 번호까지 맞게 보고했습니다. 그림을 실제로 받아 봤다는 뜻입니다.

닷에서는 12월 18일 무렵부터 gpt-6.3-astra 작업자를 부를 수 없습니다. 그래서 닷의 그림은 지금 다시 만들어 볼 수 없습니다.

<img src="images/drawing-dot.webp" alt="ChatGPT 닷이 강도를 올려 가며 그린 펠리컨 여덟 장">

*일손을 쓴 ChatGPT 닷입니다. 윗줄은 low, medium, high, xhigh, 아랫줄은 max 두 장과 persistent 두 장입니다.*

| low부터 max까지 10번씩 | Codex | Pi | 닷 + 일손 |
|---|---:|---:|---:|
| 평균 시간(초) | 500.5 | 497.9 | 425.0 |
| 고친 뒤 다시 본 횟수, 합계 | 25 | 20 | 14 |

닷은 더 빨리 끝냈고 다시 본 횟수는 적었습니다. 횟수로 그림의 품질을 말할 수는 없습니다. 직접 열어 보고 판단해 주세요.

### 모든 실행

숫자는 **걸린 시간(초) · 렌더 횟수 · 고친 뒤 다시 본 횟수 · 확인 번호가 맞은 횟수**입니다. 시간을 누르면 그림이 열립니다.

| 요청 강도 | Codex | Pi | Dot + Ilson |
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
| Persistent 1 | [1034.3](svg/2026-12-17/codex-persistent-1.svg) · 10 · 4 · 8 | 미지원 | [733.0](svg/2026-12-17/dot-persistent-1.svg) · 5 · 2 · 5 |
| Persistent 2 | [956.0](svg/2026-12-17/codex-persistent-2.svg) · 12 · 2 · 7 | 미지원 | [901.2](svg/2026-12-17/dot-persistent-2.svg) · 7 · 2 · 7 |
| Max + Persistent¹ 1 | — | [817.1](svg/2026-12-17/pi-persistent-1.svg) · 5 · 2 · 4 | — |
| Max + Persistent¹ 2 | — | [854.0](svg/2026-12-17/pi-persistent-2.svg) · 4 · 2 · 4 | — |

¹ 순정 Pi에는 Persistent 선택지가 없어 Max에 일손의 지속 개선 지침만 더한 두 실행을 분리했습니다. Ultra는 이번 그림 시험 대상에서 제외했습니다.

첫 렌더를 기준으로 이후에 처음 등장한 전체 PNG 해시만 수정 후 재검사로 셉니다. 같은 그림을 다시 확대해도 렌더 횟수만 늘어납니다. 확인 번호는 전체 그림과 384픽셀 확대 그림 아래에 무작위로 붙인 두 숫자를 최종 답변과 대조합니다. 번호가 틀리거나 빠져도 렌더 기록은 유지합니다.

Codex와 Pi는 실행 시작부터 종료까지, 닷은 과제 발송부터 연결된 완료 보고까지 측정했습니다. 대기와 통신이 포함됩니다. 닷은 일손의 Pi 세션에서 허용된 저장·수정·렌더 도구를 썼습니다. 첫 완료 보고 후 추가 턴은 요청하지 않았습니다. 강도는 요청값이며 닷의 실제 설정은 확인할 수 없었습니다. 각 조건은 두 번뿐입니다. [공통 과제와 실행별 기록](svg/2026-12-17/results.json)에서 시각 검사와 최종 파일 일치 여부를 확인할 수 있습니다.

<details>

<summary>원본 SVG 36개 펼쳐 보기</summary>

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
