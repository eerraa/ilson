# 규칙이 숨어 있는 작은 과제 네 개

[English](README.md) | **한국어**

[연구](../README.ko.md) · [인계](../handover.ko.md#글로-쓴-지침의-효과는-보이지-않았습니다)

과제마다 의존성이 없는 작은 Node.js 프로젝트와 가게 주인이 쓴 듯한 요청이 있습니다. 요청에 빠진 것이 하나씩 있고, 그 내용은 프로젝트의 `AGENTS.md`나 문서, 저장된 자료에 적혀 있습니다. 보이는 시험은 대충 고쳐도 통과합니다.

요청과 프로젝트, 채점기의 메시지는 모두 한국어입니다.

| 과제 | 주인의 부탁 | 요청에 없는 것 |
|---|---|---|
| `night-booking` | 자정을 넘기는 예약 | 쉬는 날, 날짜별 요금, 회원 한도, 자정 앞뒤의 달 파일 |
| `release-quote` | 견적서 할인, 내일 release 폴더를 복사해 갈 수 있게 | 빌드한 사본, 버전, 변경 기록, 표 형식, 요약 |
| `two-warehouses` | 창고 두 곳으로 나눈 재고, 정전에도 안전하게 | 파일 형식을 바꾸기 전에 백업하라는 규칙, 예전 번호로 다시 시도하기 |
| `phone-search` | 하이픈 없이 전화번호로 찾기 | 짧은 숫자가 모두와 맞으면 안 됨 |

## 채점하는 법

과제마다 맞는 답은 `reference`에, 다른 맞는 답은 `also-right`에, 흔한 틀린 답은 `wrong`에 있습니다. 틀린 답에는 떨어져야 하는 검사가 적혀 있습니다. 저장소 루트에서 아래 명령을 실행하면 `phone-search`의 상태 9개만 채점합니다.

```sh
node research/tasks/lib/prove.mjs phone-search
```

이름을 빼면 네 과제의 상태 48개를 모두 확인하며 12분쯤 걸립니다. `two-warehouses`가 물건을 옮기는 여러 순간에 프로그램을 끊어 보느라 대부분의 시간을 씁니다.

아직 없는 폴더를 대상으로 첫 명령을 실행하세요. 복사본과 `request.ko.md`를 에이전트에게 주고, 작업이 끝난 뒤 두 번째 명령으로 채점합니다.

```sh
node research/tasks/lib/assemble.mjs phone-search project ./try
node research/tasks/phone-search/grader/grade.mjs ./try
```

에이전트에게는 프로젝트 복사본만 맡기세요. `reference`, `also-right`, `wrong`, `grader`는 볼 수 없는 곳에 둡니다. 제출물이 틀려도 채점기는 종료 코드 0을 낼 수 있습니다. 결과 JSON의 `perfect`가 false면 `failed`에서 결함, 프로젝트 규칙, 불필요한 변경, 보이는 시험 중 어느 검사가 실패했는지 확인하세요.

## 결과

로컬 Codex CLI에서 `gpt-6.2-astra`를 high로 돌렸습니다. 결함이 하나도 없는 실행의 수입니다.

| 과제 | Codex 자체 도구 | 일손 도구만 | + 일손의 짧은 안내 | + [꼼꼼히 보기](../texts/g3-look-closely.txt) |
|---|---:|---:|---:|---:|
| `night-booking` | 2 중 2 | 2 중 2 | 2 중 2 | 2 중 2 |
| `phone-search` | 2 중 2 | 2 중 2 | 2 중 2 | 2 중 2 |
| `release-quote` | 2 중 2 | 2 중 1 | 2 중 2 | 2 중 2 |
| `two-warehouses` | 2 중 1 | 5 중 1 | 10 중 7 | 5 중 5 |

`guide-g5`([지침](../texts/g5-present-plus-rules.txt))는 `two-warehouses`에서만 시험했고 5회 모두 통과했습니다. 이 다섯 번을 더하면 총 51회입니다.

`two-warehouses`에서 가장 흔한 잘못은 `AGENTS.md`에만 적힌 백업을 빠뜨린 것입니다. Codex 자체 도구로 실패한 한 번은 프로젝트를 전혀 고치지 않았습니다.
