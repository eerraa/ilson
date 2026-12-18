# 일손 (Ilson)

[English](README.md) | **한국어**

**일손은 Windows에서 동작하는 범용 코딩 에이전트 실행환경입니다.**

에이전트에게 저장소를 열어 주고 코드를 고친 뒤 빌드와 테스트까지 맡기세요. 일손은 PC에서 파일과 명령을 다루는 도구, 결과를 재검사하도록 안내하는 범용 하네스, 사용자가 승인한 스킬과 MCP 도구를 제공합니다. **하네스는 아직 개발 중입니다.**

**[포터블 ZIP](manager/README.ko.md#포터블-zip)**은 전체 압축을 푼 뒤 `Ilson.exe`로 실행합니다. 설정과 스킬·MCP 보관함은 `%USERPROFILE%\.ilson`에 남아 같은 경로에서 프로그램만 교체할 수 있습니다.

**웹 관리 화면**은 이 PC에서만 열립니다. 새 연결을 만들 때 작업 폴더를 생략할 수 있습니다. 기본 정책은 **전체 접근**이며 승인한 클라이언트가 현재 Windows 사용자 권한으로 명령을 실행합니다.

로컬 에이전트에게 설정을 맡기려면 [에이전트용 설정 가이드](docs/agent-setup.ko.md)를 전달하세요. 포터블 폴더에서 `.\node.exe src/setup.ts --help`로 시작합니다.

**[Windows x64 다운로드](https://github.com/eerraa/ilson/releases/download/v0.0.9/Ilson-0.0.9-portable-windows-x64.zip)** · [시작하기](docs/start.ko.md) · [관리 앱 사용법](manager/README.ko.md)

일손 0.0.9에는 하네스 V16과 Pi 세션 연결이 포함됩니다. 같은 소스에서 서버와 관리 앱을 함께 배포합니다. V16은 일손에 내장된 하네스의 내부 버전입니다.

## 내 PC에 에이전트의 작업 환경을 구성하세요

[관리 앱](manager/README.ko.md)에서 스킬과 MCP 서버를 등록하고 에이전트마다 사용할 폴더, 도구, 명령과 만료 시간을 정합니다. ChatGPT 커넥터 설정과 다른 호스트의 연결도 관리할 수 있습니다. [카탈로그](CATALOG.ko.md#pc_code-안에서-사용)에 도구를 더해도 커넥터에는 기본 도구 8개가 보입니다. 에이전트는 `pc_code`에서 필요한 스킬 문서와 승인된 도구를 찾습니다.

현재 주 사용 경로는 ChatGPT 클라우드 에이전트인 닷입니다. ChatGPT나 Claude 같은 호스트가 모델을 실행하고, 일손은 원격 MCP 서버로 연결됩니다. 특정 모델이나 호스트에 묶이지 않고 API 모델도 직접 연결하는 것이 목표입니다. 현재 API 실험에는 별도 시험 실행기를 썼습니다.

## Pi와 일손의 역할

일반 연결에서는 호스트가 모델을 실행하고 일손이 도구와 사용 권한을 관리합니다. `pc_code`는 Pi Code Mode를 사용합니다. 스킬은 `SKILL.md`와 승인된 자료를 읽으며 MCP 도구는 일손 카탈로그에서 작업자별로 허용합니다. 사용자의 Pi 설정이나 설치된 확장을 자동으로 가져오지 않습니다.

작업 순서까지 관리하는 호스트는 [Pi 세션 연결](docs/operations.ko.md#pi-세션-연결)을 선택할 수 있습니다. 이 경로에서는 Pi Coding Agent SDK가 도구 호출과 후속 턴을 처리합니다. 일손은 현재 파일과 검사 기록을 대조합니다. 일반 ChatGPT 연결만으로는 닷의 내부 추론 시간이나 종료 시점을 정할 수 없습니다.

## SVG 실측 결과

Astra 6.3에 ‘맑은 낮 해변 산책로에서 자전거를 타는 펠리컨’을 그려 달라고 요청했습니다. 세 환경에서 같은 과제를 12회씩 수행했습니다. **36개 모두 제출한 SVG를 다시 렌더했을 때 시험 중 마지막으로 생성한 PNG와 일치했습니다.** 최종 이미지의 확인 번호까지 맞은 경우는 35개입니다.

공통 강도 Low부터 Max까지 10회씩 비교하면, 일손을 쓴 닷은 건당 평균 425초 동안 수정 후 총 14회 재검사했습니다. Codex는 평균 500.5초와 총 25회, Pi는 평균 497.9초와 총 20회였습니다. 닷은 평균 완료 시간이 짧았고 수정 후 재검사도 적었습니다. 이 수치만으로 그림의 품질이나 실행기 간 동등성을 판단할 수 없습니다.

2026년 12월 17일에 실행한 0.0.1 후보 기준입니다. 아래 숫자는 **완료 시간(초) · 렌더 횟수 · 수정 후 재검사 횟수 · 확인 번호 일치 횟수**입니다. 시간을 누르면 원본 SVG가 열립니다. 그림의 완성도는 직접 비교해 보세요.

| 요청 강도 | Codex | Pi | Dot + Ilson |
|---|---:|---:|---:|
| Low 1 | [106.9](docs/svg/codex-low-1.svg) · 3 · 2 · 2 | [100.0](docs/svg/pi-low-1.svg) · 2 · 1 · 2 | [108.1](docs/svg/dot-low-1.svg) · 2 · 1 · 2 |
| Low 2 | [101.4](docs/svg/codex-low-2.svg) · 2 · 1 · 2 | [86.3](docs/svg/pi-low-2.svg) · 2 · 1 · 2 | [126.8](docs/svg/dot-low-2.svg) · 2 · 1 · 2 |
| Medium 1 | [168.2](docs/svg/codex-medium-1.svg) · 3 · 1 · 3 | [163.4](docs/svg/pi-medium-1.svg) · 2 · 1 · 2 | [172.2](docs/svg/dot-medium-1.svg) · 2 · 1 · 2 |
| Medium 2 | [153.3](docs/svg/codex-medium-2.svg) · 2 · 1 · 2 | [154.8](docs/svg/pi-medium-2.svg) · 2 · 1 · 2 | [151.9](docs/svg/dot-medium-2.svg) · 2 · 1 · 2 |
| High 1 | [515.6](docs/svg/codex-high-1.svg) · 5 · 3 · 4 | [436.7](docs/svg/pi-high-1.svg) · 3 · 2 · 2 | [373.2](docs/svg/dot-high-1.svg) · 2 · 1 · 2 |
| High 2 | [471.5](docs/svg/codex-high-2.svg) · 6 · 3 · 4 | [390.1](docs/svg/pi-high-2.svg) · 4 · 2 · 4 | [503.0](docs/svg/dot-high-2.svg) · 5 · 2 · 5 |
| XHigh 1 | [748.5](docs/svg/codex-xhigh-1.svg) · 7 · 4 · 7 | [901.2](docs/svg/pi-xhigh-1.svg) · 9 · 3 · 8 | [502.2](docs/svg/dot-xhigh-1.svg) · 4 · 1 · 3 |
| XHigh 2 | [875.0](docs/svg/codex-xhigh-2.svg) · 5 · 4 · 4 | [745.9](docs/svg/pi-xhigh-2.svg) · 4 · 2 · 4 | [634.5](docs/svg/dot-xhigh-2.svg) · 5 · 2 · 4 |
| Max 1 | [912.6](docs/svg/codex-max-1.svg) · 6 · 3 · 6 | [1002.3](docs/svg/pi-max-1.svg) · 8 · 2 · 7 | [868.8](docs/svg/dot-max-1.svg) · 5 · 2 · 4 |
| Max 2 | [952.1](docs/svg/codex-max-2.svg) · 7 · 3 · 7 | [998.2](docs/svg/pi-max-2.svg) · 6 · 5 · 6 | [809.7](docs/svg/dot-max-2.svg) · 3 · 2 · 3 |
| Persistent 1 | [1034.3](docs/svg/codex-persistent-1.svg) · 10 · 4 · 8 | 미지원 | [733.0](docs/svg/dot-persistent-1.svg) · 5 · 2 · 5 |
| Persistent 2 | [956.0](docs/svg/codex-persistent-2.svg) · 12 · 2 · 7 | 미지원 | [901.2](docs/svg/dot-persistent-2.svg) · 7 · 2 · 7 |
| Max + Persistent¹ 1 | — | [817.1](docs/svg/pi-persistent-1.svg) · 5 · 2 · 4 | — |
| Max + Persistent¹ 2 | — | [854.0](docs/svg/pi-persistent-2.svg) · 4 · 2 · 4 | — |

¹ 순정 Pi에는 Persistent 선택지가 없어 Max에 일손의 지속 개선 지침만 더한 두 실행을 분리했습니다. Ultra는 이번 그림 시험 대상에서 제외했습니다.

첫 렌더를 기준으로 이후에 처음 등장한 전체 PNG 해시만 수정 후 재검사로 셉니다. 같은 그림을 다시 확대해도 렌더 횟수만 늘어납니다. 확인 번호는 전체 그림과 384픽셀 확대 그림 아래에 무작위로 붙인 두 숫자를 최종 답변과 대조합니다. 번호가 틀리거나 빠져도 렌더 기록은 유지합니다.

Codex와 Pi는 실행 시작부터 종료까지, 닷은 과제 발송부터 연결된 완료 보고까지 측정했습니다. 대기와 통신이 포함됩니다. 닷은 일손의 Pi 세션에서 허용된 저장·수정·렌더 도구를 썼습니다. 첫 완료 보고 후 추가 턴은 요청하지 않았습니다. 강도는 요청값이며 닷의 실제 설정은 확인할 수 없었습니다. 각 조건은 두 번뿐입니다. [공통 과제와 실행별 기록](docs/svg/results.json)에서 시각 검사와 최종 파일 일치 여부를 확인할 수 있습니다.

<details>

<summary>원본 SVG 36개 펼쳐 보기</summary>

| Codex Low #1 | Pi Low #1 | Dot + Ilson Low #1 |
|---|---|---|
| ![Codex Low #1](docs/svg/codex-low-1.svg) | ![Pi Low #1](docs/svg/pi-low-1.svg) | ![Dot + Ilson Low #1](docs/svg/dot-low-1.svg) |

| Codex Low #2 | Pi Low #2 | Dot + Ilson Low #2 |
|---|---|---|
| ![Codex Low #2](docs/svg/codex-low-2.svg) | ![Pi Low #2](docs/svg/pi-low-2.svg) | ![Dot + Ilson Low #2](docs/svg/dot-low-2.svg) |

| Codex Medium #1 | Pi Medium #1 | Dot + Ilson Medium #1 |
|---|---|---|
| ![Codex Medium #1](docs/svg/codex-medium-1.svg) | ![Pi Medium #1](docs/svg/pi-medium-1.svg) | ![Dot + Ilson Medium #1](docs/svg/dot-medium-1.svg) |

| Codex Medium #2 | Pi Medium #2 | Dot + Ilson Medium #2 |
|---|---|---|
| ![Codex Medium #2](docs/svg/codex-medium-2.svg) | ![Pi Medium #2](docs/svg/pi-medium-2.svg) | ![Dot + Ilson Medium #2](docs/svg/dot-medium-2.svg) |

| Codex High #1 | Pi High #1 | Dot + Ilson High #1 |
|---|---|---|
| ![Codex High #1](docs/svg/codex-high-1.svg) | ![Pi High #1](docs/svg/pi-high-1.svg) | ![Dot + Ilson High #1](docs/svg/dot-high-1.svg) |

| Codex High #2 | Pi High #2 | Dot + Ilson High #2 |
|---|---|---|
| ![Codex High #2](docs/svg/codex-high-2.svg) | ![Pi High #2](docs/svg/pi-high-2.svg) | ![Dot + Ilson High #2](docs/svg/dot-high-2.svg) |

| Codex XHigh #1 | Pi XHigh #1 | Dot + Ilson XHigh #1 |
|---|---|---|
| ![Codex XHigh #1](docs/svg/codex-xhigh-1.svg) | ![Pi XHigh #1](docs/svg/pi-xhigh-1.svg) | ![Dot + Ilson XHigh #1](docs/svg/dot-xhigh-1.svg) |

| Codex XHigh #2 | Pi XHigh #2 | Dot + Ilson XHigh #2 |
|---|---|---|
| ![Codex XHigh #2](docs/svg/codex-xhigh-2.svg) | ![Pi XHigh #2](docs/svg/pi-xhigh-2.svg) | ![Dot + Ilson XHigh #2](docs/svg/dot-xhigh-2.svg) |

| Codex Max #1 | Pi Max #1 | Dot + Ilson Max #1 |
|---|---|---|
| ![Codex Max #1](docs/svg/codex-max-1.svg) | ![Pi Max #1](docs/svg/pi-max-1.svg) | ![Dot + Ilson Max #1](docs/svg/dot-max-1.svg) |

| Codex Max #2 | Pi Max #2 | Dot + Ilson Max #2 |
|---|---|---|
| ![Codex Max #2](docs/svg/codex-max-2.svg) | ![Pi Max #2](docs/svg/pi-max-2.svg) | ![Dot + Ilson Max #2](docs/svg/dot-max-2.svg) |

| Codex Persistent #1 | Pi Max + Persistent #1 | Dot + Ilson Persistent #1 |
|---|---|---|
| ![Codex Persistent #1](docs/svg/codex-persistent-1.svg) | ![Pi Max + Persistent #1](docs/svg/pi-persistent-1.svg) | ![Dot + Ilson Persistent #1](docs/svg/dot-persistent-1.svg) |

| Codex Persistent #2 | Pi Max + Persistent #2 | Dot + Ilson Persistent #2 |
|---|---|---|
| ![Codex Persistent #2](docs/svg/codex-persistent-2.svg) | ![Pi Max + Persistent #2](docs/svg/pi-persistent-2.svg) | ![Dot + Ilson Persistent #2](docs/svg/dot-persistent-2.svg) |

</details>

## 코딩 과제에서 확인한 결과

시험 빌드 V7에서 **닷 Astra High와 Max, 로컬 Codex High가 각각 42개 검사를 모두 통과했습니다.** 경로 선택기와 UTF-8 작업 로그의 결함을 고치고, 세 파일에 걸친 인터페이스를 바꾼 뒤 빌드와 32초 테스트를 끝까지 실행했습니다. 로컬 Codex는 자체 도구와 일손을 쓴 경우 모두 같은 점수를 받았습니다.

- **코딩 검증** — 도구 목록을 새로고침한 뒤 닷은 여러 파일을 변경한 네 작업 모두에서 첫 저장 전에 세 파일 전체를 검사했습니다. 새로고침 전에는 한 작업에서만 그랬습니다. 외부 API 실행기와 일손 V6는 앞의 두 과제에서 30개 검사를 통과했습니다.
- **SVG 검증** — 닷과 로컬 Codex 모두 렌더를 보고 그림을 수정했습니다. 로컬 Codex는 네 영역을 확대해 수정 전후를 대조했습니다. 별도 API 실험에서도 영역을 선택하는 함수를 제공하자 모델이 직접 고른 네 곳을 수정 후 다시 확인했습니다. SVG는 검증 과정을 관찰하는 지표 중 하나입니다.

조건마다 한 번씩 실행했습니다. 장시간 작업이나 반복 실패 후 복구까지 Codex와 동등한지는 확인하지 못했습니다. V6와 V7은 실험 단계이며 다운로드용 ZIP의 버전과 다릅니다. [벤치마크에서 과제별 점수와 한계 보기](docs/benchmarks.ko.md)

## 어제는 통과했는데 오늘 실패한 테스트가 있나요?

두 번의 테스트 결과를 담은 폴더에 15분 동안 읽기 권한만 주고 대화창에서 이렇게 요청해 보세요.

> **나** 내 PC에서 어제와 오늘의 테스트 실패 목록을 비교하고, 새로 실패한 항목만 알려 줘.
>
> **에이전트** 새로 실패한 테스트는 `checkout_retries` 한 건입니다.

[실행 예제](docs/agent.ko.md#테스트-결과-비교)에서는 `pc_code` 한 번으로 두 파일을 읽고 PC에서 비교합니다. 대화에는 새로 실패한 테스트 이름과 두 번의 읽기 기록만 돌아옵니다.

## 이런 일도 맡길 수 있습니다

- **[수정 권한 없이 코드 검토 맡기기](docs/access.ko.md)** — 작업자마다 만료 시간을 정하고 검토가 끝나면 바로 권한을 회수하세요.
- **[오래 걸리는 검사 돌리기](docs/agent.ko.md#긴-작업-결과-받기)** — 응답이 끊겨도 같은 작업 ID로 결과를 다시 받을 수 있습니다.
- **[진행 상황 확인하기](docs/operations.ko.md#최근-활동)** — 관리 앱에서 최근 호출을 확인하고 실행 중인 작업을 중단할 수 있습니다.

## 연결 전에 확인하세요

Windows x64와 PC로 요청을 전달하는 공개 HTTPS 주소가 필요합니다. 포터블 ZIP에는 Node.js가 포함되며 .NET을 따로 설치할 필요가 없습니다. [ZIP 확인과 15분 읽기 실습](docs/start.ko.md) · [소스에서 빌드](docs/build.ko.md)

**처음에는 파일 읽기만 허용하세요.** 일손의 파일 도구는 허용한 폴더 안에서 동작합니다. 실행을 허용한 프로그램은 Windows 계정 권한으로 다른 폴더에도 접근할 수 있습니다. 에이전트는 읽은 내용을 대화로 보낼 수 있습니다.
