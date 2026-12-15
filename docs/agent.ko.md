# 일손으로 작업하기

[English](agent.md) | **한국어**

[일손](../README.ko.md) · [시작하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

PC 소유자에게 받은 작업자 ID를 사용하세요. 처음 두 예제는 [시작하기](start.ko.md)의 읽기 전용 작업자 `reader7`을 씁니다. 권한을 회수하기 전에 실행하세요. 로그인 코드를 요청하지 마세요.

## PC에서 파일 처리하기

### 테스트 결과 비교

PC 소유자가 실습에 쓰던 PowerShell 창에서 테스트 실패 목록 두 개를 만듭니다. 한 줄에 하나씩 실패한 테스트 이름을 적습니다.

```powershell
Set-Content -LiteralPath (Join-Path $demo 'yesterday.txt') -Value 'login_timeout' -Encoding ascii
Set-Content -LiteralPath (Join-Path $demo 'today.txt') -Value 'login_timeout','checkout_retries' -Encoding ascii
```

작업자에게 `pc_code`의 `agent`를 `reader7`로 설정하고 아래 스크립트를 실행하도록 요청하세요. 두 목록이 각각 한 페이지에 들어가는 예제입니다. 결과가 일부만 오면 비교를 중단합니다.

```js
const failures = []
for (const path of ["yesterday.txt", "today.txt"]) {
  const page = await tools.pc_read({ path })
  if (page.error) return page.error
  if (page.nextCursor) return "Read all pages before comparing"
  failures.push(page.text.trim().split(/\r?\n/).filter(Boolean))
}
const previous = new Set(failures[0])
return failures[1].filter(name => !previous.has(name))
```

결과는 `value: ["checkout_retries"]`와 읽기 성공 기록 두 건입니다. `page` 객체를 통째로 반환하면 파일 내용도 대화에 들어갑니다.

### 파일 두 개 요약

작업자 `reader7`로 `pc_code`에서 다음 코드를 실행하세요. 한 번의 요청으로 두 파일을 읽어 앞뒤 공백을 뺀 길이를 계산하고 다음 호출에서 사용할 수 있도록 저장합니다.

```js
const paths = ['hello.txt', 'second.txt']
const pages = await Promise.all(paths.map(path => tools.pc_read({ path })))
for (const page of pages) {
  if (page.error || page.nextCursor) return page.error ?? 'more pages'
}
const sizes = pages.map(page => page.text.trim().length)
store('sizes', sizes)
return sizes
```

`value: [11,5]`와 `calls`의 읽기 성공 기록 두 건을 확인하세요. 같은 대화에서 `pc_code`로 저장한 값을 확인합니다.

```js
return { sizes: load('sizes'), state: await recovery() }
```

같은 길이가 나와야 합니다. 작업 프로세스가 바뀌었다면 [스크립트 복구](#스크립트-이어-하기)를 보세요.

## 프로그램 실행하기

### 긴 작업 결과 받기

이 별도 예제는 작업자 `builder7`이 인자를 받지 않는 검토된 지정 프로그램 `project-check`에 대한 권한을 이미 가졌다고 가정합니다. 고유한 작업 ID와 대기 시간 0으로 **pc_exec**를 호출해 제출합니다.

```json
{"agent":"builder7","op":"check-01","program":"project-check","args":[],"waitSeconds":0}
```

같은 ID로 **pc_job**을 호출해 결과를 받습니다. 응답을 잃은 뒤에도 같습니다.

```json
{"agent":"builder7","op":"check-01","waitSeconds":30}
```

`running`이면 작업 조회를 반복하세요. 종료 후에도 `more`가 참이면 `nextCursor`를 `cursor`로 전달해 다음 페이지를 계속 읽고 출력이 잘렸는지 확인하세요. 성공 여부는 `status: "exited"`와 `code: 0`으로 확인합니다. `unknown`이면 실제 결과를 살펴본 뒤 다음 행동을 정하세요. 출력을 받으려고 새 ID로 다시 제출하지 마세요.

## 다른 도구 사용

- **다른 클라우드 커넥터**는 대화 안에 그대로 있습니다. 예를 들어 기존 커넥터로 티켓을 읽고, 일손에게 프로젝트를 확인하게 한 뒤, 게시하기 전에 요약을 검토하세요. 커넥터 도구는 `pc_code` 안에 자동으로 나타나지 않습니다.
- **MCP 도구(stdio 또는 Streamable HTTP)와 스킬**은 [PC에 등록](../CATALOG.ko.md#pc에서-준비)할 수 있습니다. 커넥터에 보이는 도구는 계속 8개입니다. 이름과 인수를 알면 `pc_code`에서 바로 호출하세요. 모르면 `return await findTools("invoice", {limit: 3})` 또는 `return await listGroups()`로 [허용된 항목을 찾으세요](../CATALOG.ko.md#pc_code-안에서-사용). 필요한 근거만 반환하세요.
- **선택 madang 조율**은 자체 엔드포인트, 방 키, 지정 메일 프로그램을 씁니다. 방 작업 흐름을 쓸 때만 ChatGPT Dot나 Claude Duet용 madang README를 따르세요. `ilson-dev:worker` 플러그인은 madang 과제를 전제로 합니다.

[스킬 자료 하나만 읽기](../CATALOG.ko.md#필요할-때만-스킬-읽기) · [프로그램 권한 확인](access.ko.md)

## 스크립트 이어 하기

성공한 `pc_code` 스크립트에서 `store("progress", {path,version,op,job})`를 씁니다. 나중 스크립트는 `load("progress")`로 읽을 수 있습니다. 민감하지 않은 작업 표시만 저장하세요. 작업자 저널은 프로세스가 끝난 뒤에도 디스크에 평문 JSON으로 남습니다. 키는 `store("progress", undefined)`로 지웁니다. 접근을 끝내도 저널은 디스크에 남습니다.

### 응답이 끊겼을 때

- 작업 프로세스가 바뀐 뒤 처음 성공한 스크립트는 `recovery: {restarted:true,keys}`를 보고합니다. 스크립트 안에서 `await recovery()`는 어떤 동작보다 먼저 `{worker,restarted,keys}`를 돌려줍니다. 저장한 진행 상태를 다시 읽고, 파일 버전을 확인하고, 검색을 다시 시작하고, UI 참조를 새로 받으세요. [MCP 상태](../CATALOG.ko.md#pc_code-안에서-사용)는 따로 확인하세요.
- 성공 응답은 스냅샷이 기록됐음을 뜻합니다. 응답을 잃어도 커밋은 됐을 수 있습니다. 계속하기 전에 저장한 진행 상태와 작업·파일 상태를 확인하세요. 실패한 스크립트도 안쪽 동작은 끝냈을 수 있습니다. 스냅샷을 다시 만들려고 그 동작을 반복하지 마세요.

### 저장 한도

- 연결과 작업자 권한마다 저널이 따로 있습니다. 클라이언트 세션은 다이제스트로 스냅샷을 고릅니다. 세션 메타데이터가 없는 클라이언트는 그 권한 안에서 대체 스냅샷 하나를 함께 씁니다. 이는 스크립트 데이터만 분리합니다. 작업, 작업 ID, MCP 서버는 권한에 속합니다.
- Pi는 UTF-16 코드 단위로 셉니다. 직렬화한 JSON 값 하나는 262,144단위까지 쓸 수 있습니다. 키와 직렬화한 값을 합쳐 스냅샷마다 1,048,576단위까지 쓸 수 있습니다. 권한마다 비어 있지 않은 스냅샷 32개까지 함께 있을 수 있습니다. 쓰지 않는 키를 지워 자리를 비우세요. 빈 스냅샷은 최근 64개만 재시작 기록을 유지합니다.
