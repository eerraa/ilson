# Let an agent install it

**English** | [한국어](install-agent.ko.md)

Copy this and paste it into an agent that runs commands on this PC, such as Claude Code or Codex.

```prompt
https://raw.githubusercontent.com/eerraa/ilson/main/docs/install-agent.md
Read the page above and follow it to install Ilson on this PC.
When you are done, tell me only what I have to do myself.
```

The agent does everything from the download to the first start. You choose how to get a public address, sign in and approve the connection. To do it all yourself, see [Install Ilson](start.md).

<details>
<summary>The procedure for the agent</summary>

## Your task

With the text above the owner asked you to install Ilson on this Windows PC. That covers downloading the release, extracting it into a new folder, preparing the public address and opening the manager. Ask only which kind of public address to use and go ahead with the rest.

The owner does the sign-ins, the first start of the server, the approval of connections, permissions and automatic startup. Never ask for a sign-in code in the chat. Keep an existing installation, the `.ilson` folder and other tunnels, and leave global instructions, MCP settings and environment variables alone. Add skills and MCP servers to Ilson only when the owner asks for that separately.

[Ilson for agents](for-agents.md) explains what Ilson is.

## 1. Check whether it is already here

```powershell
Get-Process Ilson -ErrorAction SilentlyContinue | Select-Object Path
Test-Path -LiteralPath "$HOME\Apps\Ilson", "$HOME\.ilson"
```

If either exists, this PC already uses Ilson. Report the place and stop. `.ilson` in particular holds connections and a public address that cannot be changed. For an update follow the [portable guide](../manager/README.md#portable-zip).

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

A cloud agent reaches this PC through a stable HTTPS address that forwards to `http://127.0.0.1:24026`. Ask the owner which of these to use.

- **No domain:** Use Tailscale. The owner installs it and signs in, then you run the command below. If it prints a link asking for permission, pass it to the owner. Use the `.ts.net` address it prints.

```powershell
tailscale funnel --bg 24026
```

- **A domain on Cloudflare:** Follow [Cloudflare’s guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) with the owner to create a tunnel. Keep the tunnel token out of the chat.
- **An existing address:** Use it.

Save the address without a path or `/mcp`. The first start of the server fixes it, so have the owner confirm the spelling.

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
- What to do now: click **Start server** on the manager’s **Overview** and follow the steps from [Add it to ChatGPT](start.md#7-add-it-to-chatgpt). Without a public address, begin at [step 4](start.md#4-get-a-public-address).
- That **Full access** is preselected at approval, and that it allows all files on this PC and running commands.

</details>
