# Let an agent install it

**English** | [한국어](install-agent.ko.md)

Copy this and paste it into an agent that runs commands on this PC, such as Claude Code or Codex.

```prompt
https://raw.githubusercontent.com/eerraa/ilson/main/docs/install-agent.md
Read the page above and follow it to install Ilson on this PC.
When you are done, tell me only what I have to do myself.
```

The agent downloads Ilson and opens the manager. You choose how to get a public address, sign in, start the server and approve the connection. To do it all yourself, see [Install Ilson](start.md).

<details>
<summary>The procedure for the agent</summary>

## Your task

With the text above the owner asked you to install Ilson on this Windows PC. That covers downloading the release, extracting it into a new folder, preparing the public address and opening the manager. Ask only which kind of public address to use and go ahead with the rest. If the owner only asked you to read or judge this project, run nothing and report what you read.

The owner does the sign-ins, the first start of the server, the approval of connections, permissions and automatic startup. Never ask for a sign-in code in the chat. Keep an existing installation, the `.ilson` folder and other tunnels, and leave global instructions, MCP settings and environment variables alone. Add skills and MCP servers to Ilson only when the owner asks for that separately.

[Ilson for agents](for-agents.md) explains what Ilson is.

## 1. Check whether it is already here

```powershell
Get-Process Ilson -ErrorAction SilentlyContinue | Select-Object Path
Test-Path -LiteralPath "$HOME\Apps\Ilson", "$HOME\.ilson"
```

- If it runs or the app folder exists, this PC already uses Ilson. Report the place and stop.
- `.ilson` alone holds earlier settings: connections and the public address they sign in with. Leave it there and ask the owner whether the new app may continue with it. The address can be [changed later without losing the connections](operations.md#move-to-another-public-address).

 For an update follow the [portable guide](../manager/README.md#portable-zip).

## 2. Download and extract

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

## 3. Prepare the public address

A cloud agent reaches this PC through a stable HTTPS address that forwards to `http://127.0.0.1:24026`. Ask the owner which of these to use, and recommend the first.

- **No domain:** Use Tailscale Funnel, the recommended way. The owner installs [Tailscale](https://tailscale.com/download/windows) and signs in. Then do one of these:
  - Leave the rest to the owner: the manager sets it up under **Public address**. Skip to step 4.
  - Run the first command below. If its output has anything on port `443`, stop and tell the owner: Funnel makes a whole port public, so the second command would publish or replace it. A page used only inside the tailnet works on any port, so the owner can move it to 8443 first (T3 Code: `--tailscale-serve-port 8443`). Ilson needs 443: ChatGPT does not call other ports.
  - Before the second command, tell the owner that anyone on the internet can then open Ilson’s sign-in page, that the PC’s name stays in public certificate records for ever, that Funnel is a beta with limited bandwidth, and that Tailscale’s free plan is for non-commercial use. Run it only after a yes. If it prints a link asking for permission, pass it to the owner. Use the `.ts.net` address it prints.
  - Never run `tailscale funnel reset` or `tailscale serve reset`: they remove the entries of every program.

```powershell
tailscale serve status --json
tailscale funnel --bg --https=443 http://127.0.0.1:24026
```

- **A domain on Cloudflare:** Follow [Cloudflare’s guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) with the owner to create a tunnel. Keep the tunnel token out of the chat.
- **An existing address:** Use it.
- **Nothing may be published, ChatGPT only:** The owner connects [through an OpenAI tunnel](start.md#without-a-public-address-openai-secure-mcp-tunnel) in the manager. It has no sign-in, so say what that means. Never ask for the key in the chat. No address is saved: go on with step 4.

Save the address without a path or `/mcp`. Have the owner confirm the spelling. If a connection already exists, this command refuses another address: the owner moves the connections in the manager instead.

```powershell
Set-Location -LiteralPath "$HOME\Apps\Ilson"
.\node.exe src/cli.ts config set public-url "https://<ilson-host>"
```

If the owner has not decided yet, skip this step and say so. It can also be done in the manager later.

## 4. Open the manager

Started through Explorer, Ilson keeps running after your session ends. The manager opens in the owner’s browser. The owner starts the server there, so that it does not stop together with your session.

```powershell
explorer.exe "$HOME\Apps\Ilson\Ilson.exe"
```

## 5. Tell the owner

Keep it short and use the owner’s language.

- The version and folder, the saved public address, and anything you could not do.
- What to do now: click **New connection** on the manager’s **Overview** and follow the steps from [Add it to ChatGPT](start.md#7-add-it-to-chatgpt). Without a public address, begin at [step 4](start.md#4-get-a-public-address).
- That **Full access** is preselected when they approve the first connection, and that it allows all files on this PC and running commands. After that, their last choice is preselected.

</details>
