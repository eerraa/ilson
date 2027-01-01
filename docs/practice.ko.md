# 읽기 전용으로 연습하기

[English](practice.md) | **한국어**

[일손](../README.ko.md) · [설치하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

새 폴더를 15분 동안 읽을 수 있는 작업자를 만듭니다. `hello.txt`를 읽은 뒤 권한을 회수하고 같은 요청이 거절되는지 확인합니다. 관리 앱과 PowerShell 중 한 가지 방법만 따라 하세요.

일손 설치와 공개 주소 준비는 [설치하기](start.ko.md)를 먼저 마치세요. 명령은 `Ilson.exe`와 `.\node.exe`가 있는 설치 폴더의 PowerShell에서 실행합니다. 소스에서 CLI만 설치했다면 `.\node.exe` 대신 `node`를 쓰세요.

## 예제 폴더 만들기

이 PowerShell 창을 열어 두세요. 설치 폴더와 실제 프로젝트에서 떨어진 곳에 새 폴더를 만듭니다. 수동 권한을 쓰고 예제 폴더를 이미 허용한 연결만 재사용할 수 있습니다. 이 경우 `$demo`를 허용된 경로 아래로 바꾸고 모든 단계에서 새 작업자 ID를 쓰세요. 연결 승인은 건너뜁니다. 에이전트 정책을 쓰는 기존 연결은 그대로 두고 이 실습에는 별도의 수동 연결을 사용하세요. 승인 코드, 로그, 개인 설정은 공유하지 마세요.

```powershell
$demo = Join-Path $env:LOCALAPPDATA ("ilson-demo-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo -ErrorAction Stop
Set-Content -LiteralPath (Join-Path $demo 'hello.txt') -Value 'ilson-ready' -Encoding ascii
Set-Content -LiteralPath (Join-Path $demo 'second.txt') -Value 'ready' -Encoding ascii
$demo
```

## 방법 A · 웹 관리 화면

1. `Ilson.exe`를 열고 [웹 관리 화면](../manager/README.ko.md#웹-관리-화면)에서 서버를 시작하세요. 새 연결이 필요하면 [ChatGPT 연결 절차](start.ko.md#7-chatgpt에-추가하기)나 사용 중인 MCP 클라이언트의 연결 절차를 따르세요. 승인할 때 **수동**을 선택하고 `$demo`만 지정한 뒤 쓰기와 명령은 꺼 둡니다.
2. **연결과 권한**에서 수동 연결을 고르고 **고급 · 수동 권한 → 권한 부여**를 여세요. 같은 폴더와 읽기 전용을 선택하세요. **기간 → 직접 입력**에 `0.25`시간(15분)을 입력하세요. 작업자 ID는 `reader7`로 입력하고 검토 후 확정하세요.
3. CLI 절차를 건너뛰고 [파일 하나 읽기](#파일-하나-읽기)로 이동하세요.

## 방법 B · PowerShell

### 서버 시작

기존 서버에서는 `config set`을 건너뛰세요.

```powershell
.\node.exe src/cli.ts config set public-url "https://<ilson-host>"
.\node.exe src/cli.ts up
.\node.exe src/cli.ts status --json
```

`router.live: true`와 `stopped: false`를 확인하세요. 이는 로컬 준비 상태입니다. 아래 로그인을 마치면 클라이언트가 공개 주소에 닿는지 확인됩니다.

시작되지 않으면 [서버가 시작되지 않을 때](start.ko.md#서버가-시작되지-않을-때)를 보세요.

### 새 연결 승인

1. `.\node.exe src/cli.ts enroll --minutes 5`를 실행합니다. 사용할 계정에 이름이 **ilson**이고 URL이 `https://<ilson-host>/mcp`인 원격 MCP 커넥터를 추가합니다. 로그인을 시작하고 번호가 나온 페이지를 열어 둡니다. 기본 리디렉션 호스트는 `chatgpt.com`과 `claude.ai`입니다.
2. PC에서 `.\node.exe src/cli.ts approvals`를 실행합니다. 페이지와 번호가 같은 줄을 찾아 `request`를 복사하고 돌아갈 곳(`redirect`)을 확인합니다. 설정을 그만두려면 `.\node.exe src/cli.ts enroll close`를 실행합니다.
3. 그 요청만 승인합니다. 새 연결 이름을 씁니다. 이 예제는 새 폴더 아래 읽기 전용 권한만 허용합니다. 승인하면 받기가 끝납니다.

```powershell
.\node.exe src/cli.ts approve "<request>" --label "ilson-demo" --folder "$demo"
```

로그인이 끝나면 `.\node.exe src/cli.ts connections --json`을 실행합니다. `activated: true`, `revoked: false`인 `ilson-demo`를 찾고 그 UUID를 아래에 씁니다.

### 읽기 권한 부여

`<uuid>`를 방금 승인한 연결의 UUID로 바꾸세요. 새 작업자 `reader7`에게 예제 폴더를 15분 동안 읽을 수 있는 권한을 줍니다.

```powershell
$connection = '<uuid>'
.\node.exe src/cli.ts grant add $connection reader7 --folder "$demo" --hours 0.25
.\node.exe src/cli.ts grants --json
```

연결, 작업자, 루트, 만료를 확인하세요. `commands: "none"`, `programs: []`, `write: false`, `ended: false`가 나와야 합니다.

## 권한 확인

### 파일 하나 읽기

연결된 대화에서 일손을 켜고 “다음 인자로 ilson **pc_read**를 한 번 호출하고 읽은 줄을 알려 줘.”라고 요청합니다. JSON만 붙여 넣으세요. 작업자 ID가 권한을 고르고, 경로는 그 루트 기준 상대 경로입니다.

```json
{"agent":"reader7","path":"hello.txt"}
```

**ilson-ready**가 나와야 합니다. PC에서 `.\node.exe src/activity.ts`를 실행해 `agent: "reader7"`, `event: "pc_read"`, `result: "ok"`인 행을 찾습니다. 도구가 없으면 계정과 커넥터 선택을 확인하세요. 접근이 거부되면 작업자 ID, 권한 만료, 서버 일시 중지 상태를 확인하세요.

권한을 회수하기 전에 [테스트 결과 비교](agent.ko.md#테스트-결과-비교)나 [파일 두 개 요약](agent.ko.md#파일-두-개-요약)도 시도할 수 있습니다.

### 접근 종료

먼저 결과를 받아 두세요. 관리 앱에서는 `reader7`을 선택하고 **회수** 단추를 누르세요. CLI로 진행했다면 같은 PowerShell 창에서 실행하세요.

```powershell
.\node.exe src/cli.ts grant end $connection reader7
.\node.exe src/cli.ts grants --json
```

CLI에서는 `ended: true`와 `reason: "ended by owner"`를 확인하세요. 어느 방법을 썼든 같은 `pc_read` 요청을 다시 보내세요. `denied`가 나오면 회수된 것입니다. 이 ID는 같은 연결에서 다시 쓸 수 없습니다.

연결은 남아 있습니다. **예제 전용 연결일 때만** **연결과 권한**에서 이름과 연결 키를 확인하고 **삭제**를 선택하세요. 삭제는 되돌릴 수 없습니다. 예제 폴더는 그대로 남으므로 필요 없을 때 따로 지우세요.
