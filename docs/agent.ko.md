# 일손으로 작업하기

[English](agent.md) | **한국어**

[일손](../README.ko.md) · [시작하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

PC 소유자에게 받은 작업자 ID를 사용하세요. 처음 두 예제는 [시작하기](start.ko.md)의 읽기 전용 작업자 `reader7`을 씁니다. 권한을 회수하기 전에 실행하세요. 로그인 코드를 요청하지 마세요.

이 파일의 일반 지침과 별개로, 호스트는 선택적으로 `src/workflow.ts`의 `createWorkflow`를 작업마다 사용할 수 있습니다. 호스트가 권한을 확인한 도구와 입력 전체의 지문을 제공하면 읽기, 선택적 사전 검사, 편집, 지정 검사를 순서대로 진행합니다. `verified`는 해당 버전의 지정 검사가 성공했다는 뜻입니다. 호스트는 보고 직전에 `status()`로 다시 확인하고 진행 중인 작업이나 버전 불일치가 있으면 수락을 보류해야 합니다. 이 모듈은 모델을 호출하거나 권한을 부여하지 않으며 단독 MCP 연결에서 자동으로 실행되지 않습니다.

일손 자체는 별도 지침 파일이나 그 파일을 읽을 전용 권한을 요구하지 않습니다. 호스트가 전달한 과제와 허용 범위를 확인하고, 변경 전에 `pc_read`로 `.`을 읽어 `folder`를 배정된 루트와 대조하세요. 첫 페이지에 여유가 있으면 `access.write`와 `access.commands`가 해당 작업자의 현재 권한을 표시합니다. 표시가 없으면 승인 여부를 추정하지 마세요. 범위가 다르거나 접근이 거절되면 해당 작업을 멈추고 보고하세요. 승인과 만료는 각 호출에서 다시 검사합니다.

승인된 도구가 필요할 때만 `pc_code` 안에서 `listGroups()`, `findTools()`, `api(name)` 순으로 필요한 정보까지 조회하세요. 이름과 인수를 알면 바로 호출할 수 있습니다. 스킬이 언급하는 다른 도구에는 별도 승인이 필요합니다. 실패하거나 결과가 불분명하면 작업 기록과 파일 버전을 확인하세요. 같은 효과를 재시도할 때는 같은 `op`와 인수를 유지하세요. 수정 후 새 검사는 새 `op`로 실행합니다.

## 검증 지침

일손 관리툴의 하네스 설정은 이 일손 홈의 모든 연결에 적용됩니다. 기본값은 켬입니다. MCP 초기화 응답에 작업 절차를 담고 새 도구 목록의 `pc_code` 설명에도 검증 지침을 제공합니다. 별도 검사 절차가 있으면 그 절차를 따르세요. 없다면 실패 가능성이 높은 사례와 그 주변 조건을 먼저 확인하고 수정 후 같은 사례를 다시 검사하세요. 그림은 렌더 결과와 필요한 부분을 직접 확인하세요. 확인한 사실과 남은 한계를 구분해 보고하세요.

PC 소유자는 `node src/cli.ts harness status --json`으로 설정을 확인하고 `status` 자리에 `on`이나 `off`를 넣어 바꿀 수도 있습니다. 설정을 바꾼 뒤 클라이언트가 이전 설명을 보관하고 있다면 도구 목록을 새로 고치거나 다시 연결하세요. 이 설정은 권한이나 실행 중인 작업을 바꾸지 않으며 별도의 검사기를 시작하지 않습니다.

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

### 이름으로 파일 찾기

`pc_glob`과 `pc_grep`은 검색한 폴더가 아니라 권한 루트를 기준으로 경로를 돌려줍니다. 받은 경로를 그대로 `pc_read`에 넘기세요. 예를 들어 `builder7`의 루트에 `src/cli.ts`와 `src/util/parse.ts`가 있다고 합시다. 슬래시가 없는 패턴은 모든 깊이에서 일치하므로 아래 요청은 두 파일을 모두 찾습니다.

```json
{"agent":"builder7","path":"src","pattern":"*.ts"}
```

결과는 `files: ["src/cli.ts","src/util/parse.ts"]`입니다. 첫 파일은 `"path":"src/cli.ts"`로 읽습니다. `src`를 한 번 더 붙이면 `not_found`가 나옵니다.

### 여러 파일을 수정하기 전에 확인하기

쓰기 권한이 있으면 파일마다 현재 버전 `base`와 새 작업 ID `op`를 넣어 `pc_edit` 요청을 준비합니다. 각 요청에 `check: true`를 넣고 모두 `checked: true`를 반환한 경우에만 적용합니다. 파일을 쓰거나 작업 ID를 예약하지 않고 버전, 대상 일치 여부, 수정 범위 중복과 크기를 검사합니다.

같은 ID로 `check`를 빼고 다시 요청합니다. 저장할 때 버전을 다시 확인합니다. 파일이 바뀌었거나 쓰기에 실패하면 멈추고 관련 파일을 다시 읽으세요. 앞서 저장한 변경은 그대로 남습니다. 저장된 파일을 대상으로 관련 테스트를 실행하세요.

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

### 검사 결과가 어떤 파일에 해당하는지 확인하기

`pc_exec`에 `track`이 표시되는 서버에서 검사 대상 소스와 테스트 파일을 지정하세요. UTF-8 텍스트 파일 1~16개, 합계 16 MiB까지 가능합니다. 명령의 작업 폴더와 관계없이 허용된 루트 기준 경로를 씁니다. 시작 전에 파일을 읽을 수 없으면 프로그램을 실행하지 않습니다.

```json
{"agent":"builder7","op":"check-02","program":"project-check","args":[],"track":["src/parse.ts","test/parse.test.ts"]}
```

종료 상태와 함께 `inputs.state`를 확인하세요. `pc_job`으로 작업 하나를 조회할 때마다 현재 파일과 다시 대조합니다. 응답 공간이 충분하면 `inputs.files`에 파일별 경로, 시작 시점의 `version`과 비교 결과도 담깁니다.

- `match`는 시작·종료·조회 시점에 관찰한 내용, 파일 식별 정보와 수정 정보가 일치한다는 뜻입니다. 테스트 실패와도 함께 나올 수 있습니다.
- `changed`는 하나 이상의 파일에서 차이가 발견됐다는 뜻입니다. 덮어쓰고 원복해도 수정 정보가 달라질 수 있습니다. 수정 후 새 `op`로 다시 검사하세요. 이전 ID로 재시도하면 이전 실행 결과를 받습니다.
- `unknown`이거나 근거가 없으면 일치 여부를 확정할 수 없습니다. 작업 프로세스가 중단되거나 응답 한도가 매우 작으면 근거가 생략될 수 있습니다.

지정한 파일만 관찰하며 관찰 사이의 변경을 놓칠 수 있습니다. 더 높은 신뢰도가 필요한 검사는 입력을 고정한 별도 사본에서 실행하고 의존성과 환경을 따로 기록하세요.

빌드가 필요한 소스를 수정했다면 새 `op`로 다시 빌드하세요. 빌드 입력은 `track`에, 생성할 파일은 `produces`에 지정합니다. 두 목록은 각각 UTF-8 텍스트 파일 1~16개, 합계 16 MiB까지입니다. 종료 코드가 0이고 `inputs.state`와 `outputs.state`가 모두 `match`인지 확인한 뒤, 새 산출물을 `track`에 넣고 테스트하세요. 기존 산출물의 파일 식별 정보와 수정 정보가 그대로이거나 종료 시 파일을 읽지 못하면 해당 결과는 `unknown`입니다. 일치는 관찰 시점의 비교 결과입니다. 어떤 프로세스가 파일을 생성했는지, 테스트가 그 파일을 읽었는지까지 증명하지는 않습니다.

테스트할 산출물을 `track`에 포함하세요. 같은 권한에서 최근 32건의 산출물 선언 중 각 경로를 마지막으로 지정한 빌드와 연결합니다. 테스트가 통과하고 `inputs.state`가 `match`여도 `inputs.buildWarning`이 있으면 빌드를 확인하세요. `changed`는 산출물 또는 빌드 입력의 차이를, `unknown`은 빌드 실패나 중단, 미갱신 또는 대조 한도 등으로 확인이 불충분함을 뜻합니다. 한 단계만 대조하며, 경고가 없어도 연결된 이력이 없을 수 있습니다. 근거가 부족하면 현재 소스로 별도 폴더에 다시 빌드하고 새 산출물을 검사하세요.

MCP 직접 호출에서 `isError`가 참이면 `content`에 있는 JSON 텍스트를 읽으세요. 서버는 UTF-8 기준 4096바이트 이하의 오류 본문을 `structuredContent`에도 담습니다. 호스트가 자체 오류를 표시할 수 있으므로 다시 시도하기 전에 원문의 `error.code`를 확인하세요.

스크립트의 `calls`는 도구가 응답했는지 나타냅니다. `code: "ok"`여도 명령은 실패할 수 있습니다. 단일 명령은 `command.status`와 `command.exitCode`를 확인하세요. 응답 공간이 부족해 명령 요약을 생략하면 `commandsOmitted: true`가 표시됩니다. 실패했거나 끝나지 않은 작업의 정보를 먼저 남깁니다. 근거가 부족하면 원래 작업을 조회하세요.

`status`가 `unknown`일 때 `interrupted: true`는 이전 작업 프로세스가 결과를 기록하지 못했다는 뜻입니다. 실제 실행 여부와 어떤 파일을 썼는지는 확정할 수 없습니다. 응답이 작으면 작업 ID나 빌드 경고를 보존하기 위해 표시가 생략될 수 있습니다. 표시가 없어도 성공으로 판단할 수 없습니다.

### 파일 변경 이력 복구하기

명령 실행 중 워커가 종료되면 `review: true`에서 시작할 때 추적한 입력과 생성할 경로를 찾을 수 있습니다. `unknown`은 완료를 확인하지 못했다는 뜻입니다. 파일과 기존 작업의 결과를 대조한 뒤 이어가세요. 한 번만 허용된 작업을 임의로 재실행하지 마세요. 새 권한은 이전 권한의 저널을 상속하지 않습니다.

중단 뒤 작업 ID를 모르면 `pc_job`에 `review: true`를 지정하세요. 권한에 따라 편집 이력, 추적한 명령, 실행 중이거나 정상적으로 종료되지 않은 명령을 최근 예약부터 보여 줍니다. 추적하지 않은 명령 중 종료 코드가 0인 경우만 빠집니다. 0이 아닌 종료 코드는 포함됩니다. 편집의 `current`는 저장 당시와 현재 파일의 바이트를 비교합니다. 명령마다 종료 상태와 입력·산출물 상태를 따로 확인하세요. 한 페이지는 최대 8건이고 파일 읽기 한도 16 MiB를 공유합니다. 한도를 넘겨 `unknown`이면 해당 작업을 개별 조회하세요. 다음 페이지에는 `nextCursor`를 `cursor`로 넘깁니다.

`pc_job` 목록에서 `too_large`와 `error.nextCursor`가 함께 오면 같은 조회의 `cursor`에 그 값을 넣어 한도를 넘은 기록 한 건을 건너뛰세요. 건너뛴 결과는 여전히 미확인 상태입니다. `error.job`이 있으면 그 값을 `job`에 넣어 해당 명령을 따로 확인하세요.

쓰기 권한이 있으면 명령 실행 권한이 없어도 `pc_job`에 `edits: true`를 지정할 수 있습니다. `op`로 특정 작업 하나를 조회하거나 `nextCursor`를 다음 요청의 `cursor`로 넘겨 최근 예약부터 차례로 읽으세요.

```json
{"agent":"builder7","edits":true}
```

`saved`는 `pc_write` 또는 `pc_edit`로 저장한 당시의 버전을 알려 줍니다. 이어서 작업하기 전에 파일을 다시 읽으세요. `pending`은 예약 중인 상태입니다. `unknown`이면 실제 파일을 확인한 뒤 복구 방법을 정하세요. 이력이 비어 있어도 변경이 없었다고 단정할 수 없습니다. 사전 검사, 해제된 예약, 경로 기록이 없는 과거 작업, 셸과 MCP 도구를 통한 변경은 이 목록에 포함되지 않습니다.

경로와 버전은 디스크의 작업자 권한별 저널에 보관하며 같은 권한을 사용하는 세션에서 공유합니다. `pc_code`가 실패해 `store`가 이전 단계에 머물러도 파일 저장은 이미 끝났을 수 있습니다.

## 다른 도구 사용

- **다른 클라우드 커넥터**는 대화 안에 그대로 있습니다. 예를 들어 기존 커넥터로 티켓을 읽고, 일손에게 프로젝트를 확인하게 한 뒤, 게시하기 전에 요약을 검토하세요. 커넥터 도구는 `pc_code` 안에 자동으로 나타나지 않습니다.
- **MCP 도구(stdio 또는 Streamable HTTP)와 스킬**은 [PC에 등록](../CATALOG.ko.md#pc에서-준비)할 수 있습니다. 커넥터에 보이는 도구는 계속 8개입니다. 이름과 인수를 알면 `pc_code`에서 바로 호출하세요. 모르면 `return await findTools("invoice", {limit: 3})` 또는 `return await listGroups()`로 [허용된 항목을 찾으세요](../CATALOG.ko.md#pc_code-안에서-사용). 필요한 근거만 반환하세요.
- **선택 madang 조율**은 자체 엔드포인트, 방 키, 지정 메일 프로그램을 씁니다. 방 작업 흐름을 쓸 때만 ChatGPT Dot나 Claude Duet용 madang README를 따르세요. `ilson-dev:worker` 플러그인은 madang 과제를 전제로 합니다.

[스킬 자료 하나만 읽기](../CATALOG.ko.md#필요할-때만-스킬-읽기) · [프로그램 권한 확인](access.ko.md)

## 스크립트 이어 하기

성공한 `pc_code` 스크립트에서 `store("progress", {path,version,op,job})`를 씁니다. 나중 스크립트는 `load("progress")`로 읽을 수 있습니다. 민감하지 않은 작업 표시만 저장하세요. 작업자 저널은 프로세스가 끝난 뒤에도 디스크에 평문 JSON으로 남습니다. 키는 `store("progress", undefined)`로 지웁니다. 접근을 끝내도 저널은 디스크에 남습니다.

### 응답이 끊겼을 때

- 변경 전에 `await recovery()`를 호출하세요. `unresolved:true`가 있으면 이전 작업 프로세스에서 결과를 기록하지 못한 편집이나 명령이 현재 권한 범위에 남아 있습니다. `pc_job({review:true})`와 실제 파일을 확인한 뒤 계속하세요. 직접 복구한 뒤에도 표시가 남을 수 있으며 자동으로 재시도하지 않습니다.
- 같은 권한을 쓰는 새 세션에도 처음 성공한 스크립트의 응답에 이 경고가 포함됩니다. 응답은 스크립트 실행 후에 도착합니다. 응답 공간이 부족하면 `keys`나 값이 거짓인 `restarted`가 생략될 수 있습니다.
- 작업 프로세스가 바뀐 뒤 처음 성공한 스크립트는 `recovery: {restarted:true,keys}`를 보고합니다. 스크립트 안에서 `await recovery()`는 어떤 동작보다 먼저 `{worker,restarted,keys}`를 돌려줍니다. 저장한 진행 상태를 다시 읽고, 파일 버전을 확인하고, 검색을 다시 시작하고, UI 참조를 새로 받으세요. [MCP 상태](../CATALOG.ko.md#pc_code-안에서-사용)는 따로 확인하세요.
- 성공 응답은 스냅샷이 기록됐음을 뜻합니다. 응답을 잃어도 커밋은 됐을 수 있습니다. 계속하기 전에 저장한 진행 상태와 작업·파일 상태를 확인하세요. 실패한 스크립트도 안쪽 동작은 끝냈을 수 있습니다. 스냅샷을 다시 만들려고 그 동작을 반복하지 마세요.

### 저장 한도

- 연결과 작업자 권한마다 저널이 따로 있습니다. `openai/session`의 다이제스트로 스냅샷을 고릅니다. 이 값이 없으면 `threadId`로 구분하고, 둘 다 없으면 해당 권한의 공용 스냅샷을 씁니다. 기존 공용 기록은 스레드로 자동 이전되지 않습니다. 이는 스크립트 데이터만 분리합니다. 작업, 작업 ID, MCP 서버는 권한에 속합니다.
- Pi는 UTF-16 코드 단위로 셉니다. 직렬화한 JSON 값 하나는 262,144단위까지 쓸 수 있습니다. 키와 직렬화한 값을 합쳐 스냅샷마다 1,048,576단위까지 쓸 수 있습니다. 권한마다 비어 있지 않은 스냅샷 32개까지 함께 있을 수 있습니다. 쓰지 않는 키를 지워 자리를 비우세요. 빈 스냅샷은 최근 64개만 재시작 기록을 유지합니다.
