# 읽기 전용으로 처음 연결하기

[English](start.md) | **한국어**

[일손](../README.ko.md) · [시작하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

새 폴더를 15분 동안 읽을 수 있는 작업자를 만듭니다. `hello.txt`를 읽은 뒤 권한을 회수하고 같은 요청이 거절되는지 확인합니다. 관리 앱과 PowerShell 중 한 가지 방법만 따라 하세요.

## Windows x64에 설치하기

1. [Node.js 24 이상](https://nodejs.org/en/download)을 설치하세요. 관리 앱을 쓰려면 [.NET 8 데스크톱 런타임 x64](https://dotnet.microsoft.com/en-us/download/dotnet/8.0)도 필요합니다.
2. [ZIP](https://github.com/eerraa/ilson/releases/download/v0.0.3/Ilson-0.0.3-windows-x64.zip)과 [SHA256SUMS.txt](https://github.com/eerraa/ilson/releases/download/v0.0.3/SHA256SUMS.txt)를 내려받고 해당 폴더에서 아래 명령을 실행하세요.

```powershell
Get-FileHash .\Ilson-0.0.3-windows-x64.zip -Algorithm SHA256
```

해시가 일치하면 신뢰하는 사용자만 수정할 수 있는 새 폴더에 ZIP 전체를 풀고 그곳에서 PowerShell을 여세요. `src/cli.ts`, `node_modules`, `bin/launcher.exe`, `bin/logon.exe`가 있는지 확인하세요. 압축을 풀어도 서버가 시작되거나 시작 설정이 바뀌지 않습니다.

**서버를 시작하기 전에** 고정 공개 HTTPS 주소를 마련하고 로컬 라우터(기본 `http://127.0.0.1:8795`)로 전달되도록 직접 설정하세요. PC에는 `https://<ilson-host>`처럼 경로 없이 입력합니다. 커넥터에는 `https://<ilson-host>/mcp`를 입력합니다. 기존 설치본은 원래 주소를 유지하세요.

## 예제 폴더 만들기

이 PowerShell 창을 열어 두세요. 설치 폴더와 실제 프로젝트에서 떨어진 곳에 새 폴더를 만듭니다. 이미 승인된 연결을 쓰려면 `$demo`를 허용된 경로 아래의 새 폴더로 바꾸고 새 작업자 ID를 사용하세요. 이때 연결 승인 단계는 건너뛰세요. 승인 코드, 로그, 개인 설정은 공유하지 마세요.

```powershell
$demo = Join-Path $env:LOCALAPPDATA ("ilson-demo-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $demo -ErrorAction Stop
Set-Content -LiteralPath (Join-Path $demo 'hello.txt') -Value 'ilson-ready' -Encoding ascii
Set-Content -LiteralPath (Join-Path $demo 'second.txt') -Value 'ready' -Encoding ascii
$demo
```

## 방법 A · 관리 앱

1. `Ilson.exe`를 열고 [처음 실행할 때](../manager/README.ko.md#처음-실행할-때)를 따라 서버를 시작하고 연결을 승인하세요. 앞에서 출력한 `$demo` 경로를 사용하고 쓰기와 명령은 허용하지 마세요.
2. **연결과 권한 → 권한 부여…**에서 같은 폴더와 읽기 전용을 선택하세요. **기간 → 직접 입력**에 `0.25`시간(15분)을 입력하세요. 작업자 ID는 `reader7`로 입력하고 검토 후 확정하세요.
3. CLI 절차를 건너뛰고 [파일 하나 읽기](#파일-하나-읽기)로 이동하세요.

## 방법 B · PowerShell

### 서버 시작

기존 서버에서는 `config set`을 건너뛰세요.

```powershell
node src/cli.ts config set public-url "https://<ilson-host>"
node src/cli.ts up
node src/cli.ts status --json
```

`router.live: true`와 `stopped: false`를 확인하세요. 이는 로컬 준비 상태입니다. 아래 로그인을 마치면 클라이언트가 공개 주소에 닿는지 확인됩니다.

### 새 연결 승인

1. `node src/cli.ts enroll --minutes 5`를 실행합니다. 사용할 계정에 이름이 **ilson**이고 URL이 `https://<ilson-host>/mcp`인 원격 MCP 커넥터를 추가합니다. 로그인을 시작하고 승인 페이지를 열어 둡니다. 기본 리디렉션 호스트는 `chatgpt.com`과 `claude.ai`입니다.
2. PC에서 `node src/cli.ts approvals`를 실행합니다. 페이지의 코드와 맞춰 보고 리디렉션을 확인합니다. 코드는 PC에만 둡니다. 설정을 그만두려면 `node src/cli.ts enroll close`를 실행합니다.
3. 그 요청만 승인합니다. 새 연결 이름을 씁니다. 이 예제는 새 폴더 아래 읽기 전용 권한만 허용합니다. 승인하면 받기가 끝납니다.

```powershell
node src/cli.ts approve "<code>" --label "ilson-demo" --folder "$demo"
```

로그인이 끝나면 `node src/cli.ts connections --json`을 실행합니다. `activated: true`, `revoked: false`인 `ilson-demo`를 찾고 그 UUID를 아래에 씁니다.

### 읽기 권한 부여

`<uuid>`를 방금 승인한 연결의 UUID로 바꾸세요. 새 작업자 `reader7`에게 예제 폴더를 15분 동안 읽을 수 있는 권한을 줍니다.

```powershell
$connection = '<uuid>'
node src/cli.ts grant add $connection reader7 --folder "$demo" --hours 0.25
node src/cli.ts grants --json
```

연결, 작업자, 루트, 만료를 확인하세요. `commands: "none"`, `programs: []`, `write: false`, `ended: false`가 나와야 합니다.

## 권한 확인

### 파일 하나 읽기

연결된 대화에서 일손을 켜고 “다음 인자로 ilson **pc_read**를 한 번 호출하고 읽은 줄을 알려 줘.”라고 요청합니다. JSON만 붙여 넣으세요. 작업자 ID가 권한을 고르고, 경로는 그 루트 기준 상대 경로입니다.

```json
{"agent":"reader7","path":"hello.txt"}
```

**ilson-ready**가 나와야 합니다. PC에서 `node src/activity.ts`를 실행해 `agent: "reader7"`, `event: "pc_read"`, `result: "ok"`인 행을 찾습니다. 도구가 없으면 계정과 커넥터 선택을 확인하세요. 접근이 거부되면 작업자 ID, 권한 만료, 서버 일시 중지 상태를 확인하세요.

권한을 회수하기 전에 [테스트 결과 비교](agent.ko.md#테스트-결과-비교)나 [파일 두 개 요약](agent.ko.md#파일-두-개-요약)도 시도할 수 있습니다.

### 접근 종료

먼저 결과를 받아 두세요. 관리 앱에서는 `reader7`을 선택하고 **회수…**를 누르세요. CLI로 진행했다면 같은 PowerShell 창에서 실행하세요.

```powershell
node src/cli.ts grant end $connection reader7
node src/cli.ts grants --json
```

CLI에서는 `ended: true`와 `reason: "ended by owner"`를 확인하세요. 어느 방법을 썼든 같은 `pc_read` 요청을 다시 보내세요. `denied`가 나오면 회수된 것입니다. 이 ID는 같은 연결에서 다시 쓸 수 없습니다.

연결은 남아 있습니다. **예제 전용 연결일 때만** 이름을 확인하고 **허용 범위 → 연결 철회…**를 선택하세요. CLI에서는 `node src/cli.ts revoke $connection`을 실행한 뒤 `connections --json`에서 `revoked: true`를 확인하세요. 이후 예제 폴더를 지우세요.
