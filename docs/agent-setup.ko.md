# 명령줄로 도구와 스킬 설정하기

[English](agent-setup.md) | **한국어**

[일손](../README.ko.md) · [설치하기](start.ko.md) · [권한](access.ko.md) · [에이전트](agent.ko.md) · [서버 운영](operations.ko.md)

웹 관리 화면 없이 PC의 터미널에서 로컬 코딩 에이전트에게 일손 설정을 맡기려는 소유자를 위한 안내입니다. `src/setup.ts`는 이 PC의 스킬 폴더와 MCP 서버를 찾아 확인하고, 로컬 항목과 공유용 검토 사본을 관리합니다. 등록, 권한 부여와 로그인은 기존 소유자 명령으로 따로 하므로 에이전트에게 어디까지 맡길지 소유자가 정할 수 있습니다.

**setup이 하지 않는 일:** 연결 승인, 카탈로그 등록, 권한 부여와 로그인은 하지 않습니다. `--execute` 없이 서버를 시작하지 않고 환경변수 값, 토큰, 로그인 파일도 복사하지 않습니다. 설정 작업은 JSON 객체 하나를 출력합니다. 종료 코드 `0`은 `"status":"ok"`, `1`은 작업 실패, `2`는 사용법 오류입니다. 예외로 `--help`는 일반 텍스트를 출력하고 `0`으로 끝나며, 명령을 생략하면 사용법을 출력하고 `2`로 끝납니다.

## 맡긴 에이전트가 지킬 규칙

작업을 맡길 때 이 절도 함께 전달하세요. 소유자는 요청이나 범위 파일에서 **범위**를 한 번 승인합니다. 예를 들어 `Claude Code` 프로필에서 가져올 수 있는 모든 서버와 서버별로 정한 도구, `claude`의 `part-check`와 `drawing-rules` 스킬, 그리고 등록과 권한 부여까지 할지를 정합니다. 에이전트는 그 범위 안의 단계를 직접 실행하고 다시 묻지 않습니다. 범위를 벗어나는 일은 소유자에게 돌려보냅니다.

| 단계 | 결정하는 사람 |
|---|---|
| `--help`, `sources`, `skills list`, `skills review`, `mcp resolve`, `library list` | 에이전트가 언제든 실행할 수 있습니다. 파일만 읽고 아무것도 시작하지 않습니다. |
| `--execute`를 붙인 `mcp discover`, `mcp review`, `mcp install` | 범위 안의 서버에만 씁니다. 이 명령은 그 프로그램을 Windows 사용자 권한으로 시작하거나 해당 URL에 연결합니다. |
| `skills install`, `mcp install` | 범위 안에서는 에이전트가 방금 확인한 검토 결과의 digest로 설치합니다. 범위 밖이면 소유자가 digest를 승인합니다. |
| OAuth 로그인 | 소유자만 합니다. 에이전트는 `oauth-required`를 보고하고 다음 서버로 넘어갑니다. |
| `approve`, `catalog.ts register`, `grant add`, `program remove`, `revoke` | 범위에 연결, 라벨, 작업자, 폴더와 기간이 정해져 있을 때만 에이전트가 실행합니다. 그 밖에는 소유자가 실행합니다. |

- 설치하기 전에 검토 결과를 확인하세요. 원본이 의도한 서버인지, 네임스페이스가 맞는지, 항목이 합의한 도구나 스킬과 정확히 같은지 봅니다. 그다음 그 검토의 digest로 설치합니다.
- 맞지 않는 것은 건너뛰고 보고하세요. 새로 생기거나 사라진 서버나 도구, `blocked`, `changed`, `source-changed`, 예상과 다른 프로그램이나 URL이 여기에 해당합니다. 범위를 임의로 넓히지 마세요.
- `changed`가 나오면 다시 검토하고, 새 검토 결과가 여전히 범위에 맞을 때만 설치하세요.
- 인증 링크를 열거나 `oauth` 아래 파일을 읽거나 환경변수 값을 출력하지 마세요.
- 상태, 라벨, 네임스페이스, 도구 이름과 digest만 보고하세요. 연결 UUID, 승인 코드, 인증 정보가 든 URL은 PC 밖으로 내보내지 마세요.

## 새 PC에서 시작하기

### 설치와 서버 시작

[일손 설치하기](start.ko.md)를 3단계까지 따른 뒤 설치 폴더에서 아래 명령을 실행하세요. 포터블 설치본과 웹 관리 화면 설치본에는 `node.exe`가 들어 있으므로 이 안내의 코드는 `$node`를 씁니다. 기존 서버 주소를 유지하려면 `config set`을 건너뛰세요.

```powershell
$ErrorActionPreference = 'Stop'
$node = if (Test-Path .\node.exe) { (Resolve-Path .\node.exe).Path } else { (Get-Command node.exe).Source }
function Invoke-Setup {
  $text = (& $node src/setup.ts @args) -join "`n"
  $result = $text | ConvertFrom-Json
  Add-Member -InputObject $result -NotePropertyName exitCode -NotePropertyValue $LASTEXITCODE -Force
  $result
}
& $node src/cli.ts config set public-url "https://<ilson-host>"
& $node src/cli.ts up
& $node src/cli.ts status --json
```

`router.live: true`와 `stopped: false`를 확인하세요. 이후 단계에서 `$node`와 `Invoke-Setup`을 다시 쓰므로 이 PowerShell 창을 열어 두세요. 일반 텍스트인 도움말은 `Invoke-Setup`을 거치지 말고 `& $node src/setup.ts --help`로 읽으세요.

### 이 PC에 설치한 항목 관리

**일손 정보**에 표시된 데이터 폴더를 사용합니다. 기본 위치는 `%USERPROFILE%\.ilson`이며 `ILSON_HOME`을 설정하면 그 경로를 사용합니다.

스킬을 직접 만들려면 `skills/<name>/SKILL.md`에 저장합니다. 명령으로 가져온 스킬은 승인한 문서만 복사됩니다. 서버 설정은 `mcp.json`의 `mcpServers` 아래 이름별로 저장됩니다. 두 서버의 `namespace`가 같으면 하나를 꺼도 어느 것도 쓰이지 않으며, **MCP 서버** 화면이 누구와 겹치는지 표시합니다. 추가와 편집은 서버를 실행하지 않습니다. 서버 하나의 설정을 JSON으로 전달할 때는 `--config`를 사용하세요. 인증 정보와 임의의 환경 변수 값은 넣지 마세요.

로컬에서 실행하는 서버는 기본으로 일손 전용 폴더를 사용자 폴더로 받습니다. 그래서 평소 앱에서 쓰던 설정과 결과를 찾지 못합니다. `"isolated_home": false`를 넣으면 다른 앱에서처럼 소유자의 사용자 폴더와 `PATH`를 그대로 씁니다. 관리 화면에서는 **MCP 서버 › 편집 › 사용자 폴더**에서 고릅니다. 모든 연결이 그 폴더를 함께 쓰고 서버가 파일을 바꿀 수 있으므로 소유자가 요청한 서버에만 쓰세요. `isolated_env`나 `assets`가 있는 서버에는 쓸 수 없습니다.

예시에서 `docs`와 주소를 승인된 대상으로 교체하세요. 마지막 줄은 서버에 접속하므로 소유자가 허용한 경우에만 실행합니다.

```powershell
Invoke-Setup skills installed
Invoke-Setup mcp add --name docs --url https://example.org/mcp
$item = (Invoke-Setup mcp list).items | Where-Object name -eq 'docs'
Invoke-Setup mcp get --name docs --revision $item.revision
Invoke-Setup mcp test --name docs --revision $item.revision --execute
```

변경 전 최신 목록의 `name`과 `revision`을 사용하세요. `mcp edit --config <file>`, `mcp enable`, `mcp disable`, `mcp remove`, `skills compare`, `skills remove`는 모두 `--name`과 `--revision`을 받습니다. `mcp discover`, `review`, `install`도 같은 두 옵션으로 로컬 서버를 지정할 수 있습니다. 삭제된 스킬은 데이터 폴더의 `skill-state` 안에 보관됩니다.

외부에서 가져와 설치하면 `library`의 검토 사본 외에 활성 상태의 로컬 스킬이나 MCP 서버가 생길 수 있습니다. 그 항목을 따르는 정책 연결은 기존 권한 안에서 사용할 수 있습니다. `local.status`와 `local.skipped`가 있으면 확인하세요. 같은 이름의 기존 로컬 항목을 그대로 둔 경우에도 보관함 사본은 설치될 수 있습니다. 수동 작업자는 등록해 부여한 사본을 쓰므로 로컬 항목을 고치거나 꺼도 그 권한은 그대로입니다.


### 카탈로그를 쓸 수 있는 연결 승인

카탈로그를 쓰려면 `named` 또는 `all` 명령을 허용한 연결이 필요합니다. 연결은 소유자만 승인합니다. 소유자가 로그인 화면과 번호가 같은 요청을 찾아 그 `request`로 승인합니다.

```powershell
& $node src/cli.ts enroll --minutes 5
& $node src/cli.ts approvals
& $node src/cli.ts approve "<request>" --label "work" --folder "<project-folder>" --commands named
& $node src/cli.ts connections --json
```

소유자가 모르는 요청은 `& $node src/cli.ts deny "<request>"`로 거절합니다.

`activated: true`, `revoked: false`인 `work`를 찾아 `id`를 복사하세요. `policy`가 null이 아니면 그 연결이 할 수 있는 일은 `ceiling`이 아니라 `policy`(`sandbox`, `approval`, `projects`)가 정합니다. 자세한 절차와 다른 권한 수준은 [새 연결 승인](practice.ko.md#새-연결-승인)과 [접근 범위 선택](access.ko.md#접근-범위-선택)을 참고하세요.

## 설정 원본 찾기

```powershell
$found = Invoke-Setup sources
$found.skills | Format-Table id,label,root,count
$found.profiles | Format-Table profile,count,available
$found.mcp | Format-Table profile,label,namespace,transport,target,blocked
$found.issues
```

`sources`는 스킬 폴더와 네 실행환경의 사용자 MCP 설정을 조회합니다. `profiles`에서 감지된 환경별 서버 수(`count`)와 가져올 수 있는 수(`available`)를 확인하세요. `--profile "<name>"`에 아래의 이름을 지정하면 해당 환경의 MCP 설정만 결과에 표시됩니다. `ref`는 실행 프로그램과 서버 설정을 식별합니다. 목록만 조회할 때는 서버가 실행되지 않습니다.

| `profile` | 사용자 홈 기준 MCP 설정 경로 |
|---|---|
| `Codex` | `.codex/config.toml` |
| `Claude Code` | `.claude.json` |
| `Antigravity` | `.gemini/config/mcp_config.json` 또는 `.gemini/antigravity/mcp_config.json` |
| `Pi` | `.pi/agent/mcp.json` |

해당 환경에 직접 등록된 서버를 가져옵니다. 중계 서버 뒤의 목록을 따로 읽지 않으므로 환경을 감지해도 서버가 0개일 수 있습니다. 이때는 MCP 주소나 실행 명령으로 추가하세요.

`blocked`에는 가져올 수 없는 이유가 표시됩니다. `disabled`는 사용 중지, `credentials`는 인증 정보나 환경 변수 의존, `command`는 자동 변환할 수 없는 명령, `unsupported`는 지원하지 않는 설정, `unavailable`은 실행 파일이나 폴더가 없다는 뜻입니다. `issues`에는 설정을 읽지 못한 환경이 나옵니다.

## 스킬 폴더 설치

스킬 폴더는 스크립트를 실행하거나 서버를 시작하지 않습니다. `sources`의 `shared`, `claude`, `pi`, `antigravity-cli` 같은 원본 `id`를 고르거나 `--root`로 원하는 폴더를 지정하세요. 에이전트는 네임스페이스로 이 스킬을 찾습니다. 라벨은 보관함 항목 이름이며 기본값은 원본 라벨입니다.

```powershell
$skill = @('--source', 'claude', '--namespace', 'manuals', '--label', 'manuals')
(Invoke-Setup skills list @skill).names
$review = Invoke-Setup skills review @skill --skill part-check --skill drawing-rules
$review | Select-Object status,count,digest
$review.previews
```

`list`는 정션 같은 연결 폴더와 그 대상을 `links`로도 돌려줍니다. 선택하기 전에 각 대상을 확인하세요. 예상하지 못한 곳을 가리키는 연결은 범위 밖입니다. 미리보기에는 문서, 읽을 수 있는 파일과 MCP 힌트가 나옵니다. 매니페스트 전체를 보려면 `--manifest`를 붙이세요. 미리보기의 스킬이 합의한 목록과 정확히 같거나 소유자가 승인하면 같은 인수와 검토한 digest로 설치합니다.

```powershell
$installed = Invoke-Setup skills install @skill --skill part-check --skill drawing-rules --digest $review.digest
$installed | Select-Object status,label,file,digest,count
```

`install`은 폴더를 다시 읽고 결과가 `--digest`와 같을 때만 사본을 저장합니다. 검토 뒤에 파일이 바뀌었으면 `changed`를 돌려줍니다. 다시 검토하고 소유자에게 보여 주세요. 설치한 사본은 원래 폴더나 링크를 옮겨도 유지됩니다. 복사한 파일은 경로와 식별 정보가 달라지므로 등록할 때는 검토 때의 값이 아니라 설치 결과의 `digest`를 쓰세요.

## MCP 서버 하나 설치

원본 형식을 하나만 고르세요. 어느 형식이든 단계는 같습니다. `discover`로 도구 목록을 받고 `review`로 선택을 고정한 뒤 `install`로 검토한 결과를 저장합니다. 각 단계는 `--execute`가 있을 때만 서버를 시작하거나 URL에 연결합니다. 없으면 `execute-required`를 돌려주고 아무것도 시작하지 않습니다.

| 원본 | 인수 |
|---|---|
| 발견한 서버 | `--ref <ref>`, 선택 `--namespace`, `--label` |
| 일손에 이미 있는 서버 | `mcp list`에서 얻은 `--name <name> --revision <revision>`, 선택 `--label` |
| stdio 실행 줄 | `--command "<line>"` 또는 표준 입력의 `--command -`, 선택 `--namespace`, `--label`, `--summary` |
| Streamable HTTP 엔드포인트 | `--url <url> --namespace <ns>`, 선택 `--oauth <alias>`, `--label`, `--summary` |

### 발견한 서버에서

```powershell
$server = $found.mcp | Where-Object { $_.profile -eq 'Claude Code' -and $_.label -eq 'notes' -and !$_.blocked }
$source = @('--ref', $server.ref, '--namespace', 'notes', '--label', 'notes')
$tools = Invoke-Setup mcp discover @source --execute
$tools.tools | Format-Table name,description
```

발견한 서버는 원래의 실행 설정, 도구 필터와 제한 시간을 그대로 씁니다. 네임스페이스 기본값도 발견한 값입니다. `sources` 이후 프로필이 바뀌었으면 `source-changed`가 나옵니다. 원본을 다시 조회하고 바뀐 대상을 소유자에게 보여 주세요.

### 실행 줄에서

먼저 실행 줄을 확인하세요. `resolve`는 아무것도 시작하지 않고 일손이 쓸 프로그램, 인수와 작업 폴더를 보여 줍니다.

```powershell
Invoke-Setup mcp resolve --command '"C:/Tools/parts/parts-mcp.exe" --stdio'
'"C:/Tools/parts/parts-mcp.exe" --stdio' | & $node src/setup.ts mcp resolve --command -
```

`invalid`는 실행 줄을 해석하지 못했다는 뜻입니다. `unavailable`은 프로그램이 없다는 뜻이고, `unsupported`는 인수 속 비밀 값처럼 setup이 복사하지 않는 형식이라는 뜻입니다. 이런 경우에는 [PC에서 준비](../CATALOG.ko.md#pc에서-준비)를 따르세요. `--command -`를 쓰면 실행 줄이 setup 프로세스의 인자에 들어가지 않습니다. 단, PowerShell에 줄을 직접 입력하면 셸 기록에는 남을 수 있습니다. 이후 `discover`, `review`, `install`에도 같은 줄을 사용합니다.

### URL에서

```powershell
$source = @('--url', 'https://mcp.example.org/mcp', '--namespace', 'notes', '--oauth', 'notes')
Invoke-Setup mcp discover @source --execute
```

HTTPS나 `127.0.0.1`, `[::1]`의 루프백 HTTP를 쓰세요. 인증 정보, 쿼리, 프래그먼트가 든 URL은 `invalid`입니다. 공개 서버라면 `--oauth`를 빼세요. API 키 헤더는 [Streamable HTTP와 OAuth](../CATALOG.ko.md#streamable-http와-oauth)를 따르세요.

### OAuth 로그인은 소유자가 결정합니다

OAuth를 쓰는 서버인데 이 PC에 해당 주소와 별칭의 로그인이 저장되어 있지 않으면 `discover`, `review`, `install`은 `oauth-required`와 `login` 명령을 돌려줍니다. setup은 로그인하지 않습니다. 에이전트는 이 명령을 소유자에게 전달하고 다른 작업을 계속합니다. 소유자는 제공자를 신뢰할지, 어느 계정을 쓸지 정한 뒤 명령을 직접 실행하고 자신의 브라우저에서 링크를 엽니다.

```powershell
& $node src/worker/mcp-oauth.ts status https://mcp.example.org/mcp notes
& $node src/worker/mcp-oauth.ts login https://mcp.example.org/mcp notes
```

로그인은 일손 데이터 폴더에 현재 Windows 사용자 전용으로 보호되어 저장됩니다. 이 카탈로그를 받은 모든 권한이 같은 계정을 씁니다. 로컬 로그인을 지우려면 소유자가 `logout`을 실행합니다. 제공자 쪽 권한은 제공자에서 회수하세요.

### 검토와 설치

`--tool`로 도구 이름을 지정하거나 `--selection`에 JSON 파일을 주세요. 선택 파일은 도구 이름 배열이며 [입력을 제한한 도구](../CATALOG.ko.md#개별-도구-제한)도 넣을 수 있습니다.

```powershell
$review = Invoke-Setup mcp review @source --tool search --tool read-note --execute
$review | Select-Object status,label,namespace,count,digest
$review.servers | ConvertTo-Json -Depth 6
```

`servers`에는 실행 설정과 선택한 항목이 나옵니다. 모든 도구 정의가 든 매니페스트 전체는 `--manifest`로 봅니다. 프로그램이나 URL, 네임스페이스와 항목을 확인하세요. 승인된 범위와 맞으면 이 digest로 설치하고, 맞지 않으면 검토 결과를 소유자에게 보여 주세요.

```powershell
$installed = Invoke-Setup mcp install @source --tool search --tool read-note --execute --digest $review.digest
$installed | Select-Object status,label,file,digest,count
```

`install`은 같은 프로세스에서 목록 조회와 검토를 다시 하고, 새 digest가 `--digest`와 같을 때만 저장합니다. 다르면 새 digest 없이 `changed`를 돌려줍니다. 검토 사본은 언제나 일손 전용 폴더를 쓰며, 로컬 서버의 `isolated_home` 설정을 따르지 않습니다.

## 한 프로필의 서버 여러 개 가져오기

승인된 범위를 `scope.json`에 적으세요. 서버 라벨마다 합의한 도구를 나열하거나, 서버가 제공하는 모든 도구를 쓰려면 `"all"`을 씁니다. `"servers":"all"`은 프로필에서 가져올 수 있는 모든 서버와 그 도구 전체를 뜻합니다. 소유자가 정확히 그렇게 요청했을 때만 쓰세요.

```json
{"profile":"Claude Code","servers":{"notes":["search","read-note"],"parts":"all"}}
```

이 반복문은 서버를 하나씩 처리합니다. 범위 안의 서버만 시작하고, 검토 결과를 합의한 도구와 대조한 뒤 방금 확인한 digest로 설치합니다. 나머지는 이유와 함께 건너뜁니다. 같은 라벨로 이미 보관함에 있는 서버도 건너뛰므로 소유자가 로그인한 뒤 반복문을 다시 실행해도 됩니다.

```powershell
$scope = Get-Content -LiteralPath scope.json -Raw | ConvertFrom-Json
$existing = @((Invoke-Setup library list).items | ForEach-Object { $_.label })
$report = @(foreach ($server in (Invoke-Setup sources --profile $scope.profile).mcp) {
  $row = [ordered]@{ label = $server.label; target = $server.target; status = ''; digest = $null; login = $null }
  $agreed = if ($scope.servers -eq 'all') { 'all' } else { $scope.servers.($server.label) }
  $source = @('--ref', $server.ref)
  if (!$agreed) { $row.status = 'not-in-scope' }
  elseif ($server.blocked) { $row.status = $server.blocked }
  elseif ($existing -contains $server.label) { $row.status = 'already-installed' }
  else {
    $found = Invoke-Setup mcp discover @source --execute
    $names = @($found.tools | ForEach-Object { $_.name })
    $wanted = if ($agreed -eq 'all') { $names } else { @($agreed) }
    if ($found.status -ne 'ok') { $row.status = $found.status; $row.login = $found.login }
    elseif (@($wanted | Where-Object { $names -notcontains $_ }).Count) { $row.status = 'tools-missing' }
    else {
      $picks = @($wanted | ForEach-Object { '--tool', $_ })
      $review = Invoke-Setup mcp review @source @picks --execute
      $entries = @($review.servers | ForEach-Object { $_.entries })
      if ($review.status -ne 'ok') { $row.status = $review.status }
      elseif (Compare-Object $entries $wanted) { $row.status = 'review-mismatch' }
      else {
        $done = Invoke-Setup mcp install @source @picks --execute --digest $review.digest
        $row.status = $done.status; $row.digest = $done.digest
      }
    }
  }
  [pscustomobject]$row
})
$report | Format-Table label,status,digest,login
```

`ok`인 항목은 설치되었습니다. 나머지는 소유자에게 보고하세요. 범위 밖인 `not-in-scope`와 차단된 서버, `login` 명령이 함께 나오는 `oauth-required`, 합의한 도구가 목록에 없는 `tools-missing`이 여기에 해당합니다. 검토에서 다른 도구가 선택된 `review-mismatch`와 실행 중 프로필이 바뀐 `changed`, `source-changed`도 보고합니다. `ref`는 실행할 프로그램과 설정을 정확히 고정하므로 프로필이 바뀌면 다른 것을 시작하지 않고 그 서버에서 멈춥니다. 소유자가 digest를 하나씩 승인하려 한다면 `review`에서 멈추고 소유자가 수락한 항목만 설치하세요.

## 등록, 권한 부여와 확인

활성 수동 연결과 새 작업자 ID를 쓰세요. 연결에 아직 없는 라벨로 등록해야 합니다. 같은 이름의 다른 카탈로그를 덮어쓰면 기존 작업자의 권한이 회수될 수 있습니다. 다른 사람이 동시에 권한을 배정하고 있다면 [관리 앱에서 검토 후 등록](../CATALOG.ko.md#pc에서-준비)하세요.

먼저 검토한 사본 목록을 확인하세요.

```powershell
$library = Invoke-Setup library list
$library.items | Format-Table id,label,kind,count,inUse,created
```

같은 창에서 고른 보관함 ID, 연결 UUID, 새 작업자 ID와 허용 폴더를 아래에 채우세요.

```powershell
$item = $library.items | Where-Object { $_.id -eq '<library-id>' }
if (!$item) { throw 'Choose a reviewed library entry' }
$connection = '<connection-uuid>'
$agent = '<fresh-agent-id>'
$program = 'catalog-' + $item.label
$rows = & $node src/cli.ts connections --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Connection lookup failed' }
$row = $rows | Where-Object { $_.id -eq $connection -and $_.activated -and !$_.revoked }
if (!$row -or $row.ceiling.commands -notin 'named','all') { throw 'Check the connection and command limit' }
if ($row.ceiling.programs.name -contains $program) { throw 'This catalog label is already registered' }
& $node src/catalog.ts register $connection $item.label $item.file $item.digest
if ($LASTEXITCODE -ne 0) { throw 'Registration failed' }
& $node src/cli.ts grant add $connection $agent --folder "<project-folder>" --hours 1 --catalog $item.label
if ($LASTEXITCODE -ne 0) { throw 'Grant failed' }
& $node src/cli.ts grants --connection $connection --agent $agent --json
```

작업자, 루트, 만료 시각, `commands: "named"`와 `programs`의 카탈로그를 확인하세요. 에이전트는 배정된 작업자 ID로 `pc_code`를 호출해 검토한 도구나 스킬을 찾습니다.

```js
return await findTools("<tool-or-skill-name>", {namespace:"<reviewed-namespace>", limit:5})
```

검색 결과의 정확한 이름을 쓰세요. 스킬은 `input:{}`와 새 `op`로 읽습니다. MCP 도구는 `api(name)`으로 인자를 확인한 뒤 승인받은 입력으로 호출하세요. [첫 호출 예제](../CATALOG.ko.md#첫-호출)는 실습용 서버를 쓰므로 실제 이름과 인자로 바꿔야 합니다.

임시 실습이었다면 먼저 결과를 받아 두세요. 같은 PowerShell 창에서 권한을 회수하고, 다른 유효하거나 만료된 권한이 쓰지 않을 때만 등록을 해제합니다. 다른 운영자가 동시에 권한을 부여할 수 있다면 해제 시점에 의존 관계를 다시 확인하는 관리 앱을 쓰세요.

```powershell
& $node src/cli.ts grant end $connection $agent
if ($LASTEXITCODE -ne 0) { throw 'Could not retire the grant' }
$grants = & $node src/cli.ts grants --connection $connection --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Grant lookup failed' }
if ($grants | Where-Object { $_.programs -contains $program -and (!$_.ended -or $_.reason -eq 'expired') }) {
  throw 'Leave the catalog registered: another grant still refers to it'
}
& $node src/cli.ts program remove $connection $program
if ($LASTEXITCODE -ne 0) { throw 'Could not unregister the catalog' }
```

더 쓸 일이 없고 등록해 둔 연결도 없다면 보관함 사본을 삭제할 수 있습니다.

```powershell
Invoke-Setup library remove --id $item.id --digest $item.digest
```

## 비밀 값 다루기

- setup 출력에는 환경변수 값, 로그인 파일과 프로필 원문이 들어가지 않습니다. 오류 결과에도 실행 줄이나 파일 내용이 다시 나오지 않습니다. `mcp` 명령이 실패했을 때의 `reason`에는 서버가 직접 보낸 오류 문장이 들어갈 수 있습니다.
- 토큰이나 키를 실행 줄, 네임스페이스, 라벨, 요약에 넣지 마세요. 실행 줄이 프로세스 목록에 남지 않도록 `--command -`를 쓰세요.
- API 키는 Windows 환경변수에 두고 카탈로그에는 변수 이름만 저장합니다. OAuth 로그인은 일손 데이터 폴더에 있습니다.
- 결과를 공유할 때는 상태, digest, 라벨과 도구 이름만 공유하세요. 연결 UUID, 승인 코드, `state.db`, `oauth` 폴더와 작업 로그는 빼세요.

## 상태 목록

| 상태 | 뜻과 다음 단계 |
|---|---|
| `ok` | 완료했습니다. `install` 결과에는 `file`, `digest`, `count`가 있습니다. |
| `usage` | 인수가 없거나 서로 충돌합니다. `--help`를 확인하세요. |
| `execute-required` | 아무것도 시작하지 않았습니다. 소유자가 이 서버를 지정하면 `--execute`를 붙여 다시 실행하세요. |
| `oauth-required` | 소유자가 결정하고, 돌려받은 `login` 명령으로 로그인합니다. |
| `changed`, `skills-changed` | 검토 뒤에 원본이 바뀌었습니다. 다시 검토하세요. |
| `source-changed` | 발견한 서버나 폴더가 바뀌었습니다. 원본을 다시 조회하세요. |
| `disabled`, `unsupported`, `unavailable` | 발견한 서버를 그대로 가져올 수 없습니다. |
| `invalid`, `invalid-list`, `invalid-skills` | 네임스페이스, 라벨, URL, 선택이나 도구 목록이 거부되었습니다. |
| `empty-folder`, `skills-limit` | SKILL.md 폴더가 없거나 크기 제한을 넘는 파일이 있습니다. |
| `in-use`, `stale` | 보관함 항목이 등록되어 있거나 항목이 바뀌었습니다. |
| `uninitialized` | 서버 홈이 새로 만들어진 상태입니다. 서버를 한 번 시작하세요. |
| `failed` | 서버가 시작되지 않았거나 응답하지 않았습니다. `reason`이 있으면 읽고, 없으면 프로그램을 직접 실행해 확인하세요. |
| `login`, `timeout` | `mcp test`에서 서버가 로그인이나 키를 거절했거나 제때 응답하지 않았습니다. `reason`을 읽으세요. |
