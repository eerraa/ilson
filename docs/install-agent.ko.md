# 에이전트에게 설치 맡기기

[English](install-agent.md) | **한국어**

아래 글을 복사해 Claude Code나 Codex처럼 이 PC에서 명령을 실행하는 에이전트에게 붙여 넣으세요.

```prompt
https://raw.githubusercontent.com/eerraa/ilson/main/docs/install-agent.ko.md
위 문서를 읽고 그대로 따라서 이 PC에 일손을 설치해 줘.
끝나면 내가 직접 해야 할 일만 알려 줘.
```

에이전트가 내려받아 관리 화면을 여는 데까지 합니다. 공개 주소를 무엇으로 만들지 고르기, 로그인, 서버 시작, 연결 승인은 직접 하면 됩니다. 처음부터 직접 하려면 [일손 설치하기](start.ko.md)를 보세요.

<details>
<summary>에이전트가 따르는 절차</summary>

## 맡은 일

소유자가 위의 글로 이 Windows PC에 일손을 설치해 달라고 했습니다. 릴리스를 내려받아 새 폴더에 풀고, 공개 주소를 준비하고, 관리 화면을 여는 것까지가 맡은 일입니다. 그 안에서는 공개 주소를 무엇으로 만들지만 묻고 나머지는 진행하세요. 소유자가 설치가 아니라 읽고 판단해 달라고만 했다면, 아무것도 실행하지 말고 내용만 알리세요.

로그인, 서버의 첫 시작, 연결 승인, 권한, 자동 시작은 소유자가 합니다. 로그인 코드를 대화에 적어 달라고 하지 마세요. 이미 있는 설치본과 `.ilson` 폴더, 다른 터널은 그대로 두고, 전역 지침과 MCP 설정, 환경 변수는 바꾸지 마세요. 스킬과 MCP 서버를 일손에 넣는 일은 소유자가 따로 요청할 때만 합니다.

일손이 무엇인지는 [에이전트를 위한 일손 소개](for-agents.ko.md)에 있습니다.

## 1. 이미 있는지 확인

```powershell
Get-Process Ilson -ErrorAction SilentlyContinue | Select-Object Path
Test-Path -LiteralPath "$HOME\Apps\Ilson", "$HOME\.ilson"
```

- 실행 중이거나 앱 폴더가 있으면 이미 쓰던 일손입니다. 위치를 알리고 멈추세요.
- `.ilson`만 있으면 예전에 쓰던 설정입니다. 연결과 그 연결이 로그인할 때 쓰는 공개 주소가 들어 있으니 그대로 두고, 새 앱이 이어서 써도 되는지 소유자에게 물으세요. 주소는 나중에 [연결을 지키며 바꿀 수 있습니다](operations.ko.md#공개-주소-옮기기).

 업데이트는 [포터블 안내](../manager/README.ko.md#포터블-zip)를 따릅니다.

## 2. 내려받아 풀기

```powershell
$ErrorActionPreference = 'Stop'
$app = "$HOME\Apps\Ilson"
if (Test-Path -LiteralPath $app) { throw "Ilson is already in ${app}. Keep it and report." }
$tmp = Join-Path ([IO.Path]::GetTempPath()) "ilson-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $tmp | Out-Null
$release = Invoke-RestMethod 'https://api.github.com/repos/eerraa/ilson/releases/latest'
$zip = ($release.assets | Where-Object name -like 'Ilson-*-portable-windows-x64.zip').name
foreach ($file in 'SHA256SUMS.txt', $zip) {
  curl.exe -fsSL --retry 3 -o "$tmp\$file" "https://github.com/eerraa/ilson/releases/download/$($release.tag_name)/$file"
  if ($LASTEXITCODE) { throw "Download failed: $file" }
}
$line = Get-Content -LiteralPath "$tmp\SHA256SUMS.txt" | Where-Object { $_.EndsWith($zip) }
$hash = (Get-FileHash -LiteralPath "$tmp\$zip" -Algorithm SHA256).Hash
if (!$line -or ($line -split '\s+')[0] -ne $hash) { throw 'The checksum does not match. Do not use this file.' }
New-Item -ItemType Directory -Force -Path "$HOME\Apps" | Out-Null
& "$env:SystemRoot\System32\tar.exe" -xf "$tmp\$zip" -C "$HOME\Apps"
if ($LASTEXITCODE) { throw 'Extraction failed' }
& "$app\Ilson.exe" --check
if ($LASTEXITCODE) { throw 'The app does not run' }
Remove-Item -LiteralPath $tmp -Recurse
```

## 3. 공개 주소 준비

클라우드 에이전트가 이 PC에 닿으려면 `http://127.0.0.1:24026`으로 전달되는 고정 HTTPS 주소가 필요합니다. 소유자에게 아래에서 무엇으로 할지 묻고, 첫째를 추천하세요.

- **도메인이 없음:** 추천하는 방법인 Tailscale Funnel을 씁니다. [Tailscale](https://tailscale.com/download/windows) 설치와 로그인은 소유자가 합니다. 그다음은 이렇게 하세요.
  - 나머지를 소유자에게 맡겨도 됩니다. 관리 화면의 **공개 주소**에서 차례대로 설정할 수 있습니다. 그러면 4단계로 넘어가세요.
  - 직접 하려면 아래 첫 명령을 실행하세요. 출력에 `443` 포트를 쓰는 항목이 있으면 멈추고 소유자에게 알리세요. Funnel은 포트를 통째로 공개하므로 둘째 명령이 그 항목을 공개하거나 바꿔 버립니다. 테일넷 안에서만 쓰는 화면은 어느 포트에서나 열리므로 소유자가 먼저 8443으로 옮기면 됩니다(T3 Code는 `--tailscale-serve-port 8443`). ChatGPT가 다른 포트로는 요청하지 않아서 일손에는 443이 필요합니다.
  - 둘째 명령을 실행하기 전에 소유자에게 알리세요. 인터넷의 누구나 일손의 로그인 화면을 열 수 있게 되고, PC 이름이 공개 인증서 기록에 영원히 남으며, Funnel은 전송량 제한이 있는 베타이고, Tailscale의 무료 요금제는 비상업용입니다. 그래도 하겠다고 할 때만 실행합니다. 브라우저에서 허용하라는 링크가 나오면 소유자에게 전하세요. 출력된 `.ts.net` 주소를 씁니다.
  - `tailscale funnel reset`과 `tailscale serve reset`은 절대 실행하지 마세요. 모든 프로그램의 항목이 지워집니다.

```powershell
tailscale serve status --json
tailscale funnel --bg --https=443 http://127.0.0.1:24026
```

- **Cloudflare에 도메인이 있음:** 소유자와 함께 [Cloudflare 안내](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)를 따라 터널을 만듭니다. 터널 토큰은 대화에 적지 않게 하세요.
- **아무것도 공개할 수 없고 ChatGPT만 씀:** 소유자가 관리 화면에서 [OpenAI 터널](start.ko.md#공개-주소-없이-openai-secure-mcp-tunnel)로 연결합니다. 로그인 확인이 없으므로 그 뜻을 설명하세요. 키를 대화에 적어 달라고 하지 마세요. 저장할 주소가 없으니 4단계로 갑니다.
- **이미 주소가 있음:** 그 주소를 씁니다.

주소를 저장합니다. 경로와 `/mcp`는 빼세요. 소유자에게 철자를 확인받으세요. 이미 연결이 있으면 이 명령은 다른 주소를 거절합니다. 그때는 소유자가 관리 화면에서 연결을 옮깁니다.

```powershell
Set-Location -LiteralPath "$HOME\Apps\Ilson"
.\node.exe src/cli.ts config set public-url "https://<ilson-host>"
```

소유자가 아직 정하지 못했으면 이 단계를 건너뛰고 그렇게 알리세요. 나중에 관리 화면에서도 할 수 있습니다.

## 4. 관리 화면 열기

탐색기를 거쳐 켜면 당신의 세션이 끝나도 일손은 계속 실행됩니다. 소유자의 브라우저에 관리 화면이 열립니다. 서버는 소유자가 그 화면에서 시작해야 당신의 세션과 함께 꺼지지 않습니다.

```powershell
explorer.exe "$HOME\Apps\Ilson\Ilson.exe"
```

## 5. 소유자에게 알리기

소유자가 쓰는 말로 짧게 알리세요.

- 설치한 버전과 폴더, 저장한 공개 주소. 하지 못한 일이 있으면 그것도 적습니다.
- 지금 할 일: 관리 화면의 **개요**에서 **새 연결**을 누르고, [ChatGPT에 추가하기](start.ko.md#7-chatgpt에-추가하기)부터 따라 합니다. 공개 주소를 정하지 않았다면 [4단계](start.ko.md#4-공개-주소-만들기)부터입니다.
- 첫 연결을 승인할 때 **전체 액세스**가 미리 선택되어 있고, 이 PC의 파일 전체와 명령 실행을 허락한다는 뜻이라는 것. 다음부터는 마지막에 고른 권한이 선택됩니다.

</details>
