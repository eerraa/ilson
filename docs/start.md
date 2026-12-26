# Install Ilson

**English** | [한국어](start.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Follow the steps from top to bottom. When you see what **Check** describes, go on to the next one. You need 64-bit Windows and ChatGPT or another MCP client to connect.

You can also [let an agent do it](install-agent.md).

## 1. Download

Click [Ilson-0.1.4-portable-windows-x64.zip](https://github.com/eerraa/ilson/releases/download/v0.1.4/Ilson-0.1.4-portable-windows-x64.zip).

**Check:** The ZIP is in your Downloads folder.

## 2. Extract

1. Right-click the ZIP and choose **Extract All**.
2. At the end of the destination, change `Downloads\Ilson-0.1.4-portable-windows-x64` to `Apps`.
3. Click **Extract**.

**Check:** `Apps` now has a folder `Ilson` with `Ilson.exe` in it. Ilson runs from this folder, so keep it.

## 3. Start Ilson

1. Double-click `Ilson.exe`.
2. If **Windows protected your PC** appears, choose **More info → Run anyway**. It can appear because Ilson has no publisher signature. Do this only for a file from the link in step 1.

**Check:** **Ilson Manager** opens in your browser and shows **First-time setup**. This page opens only on this PC.

## 4. Get a public address

An agent in the cloud needs an address starting with `https://` to reach this PC. Ilson does not create it. Follow **only one** of these two. If you already have an address, make it forward to `http://127.0.0.1:24026` and go on.

### Without a domain: Tailscale

1. Install [Tailscale](https://tailscale.com/download) and sign in.
2. Open a new PowerShell window and run this command. The first time, it asks for permission in the browser.

```powershell
tailscale funnel --bg 24026
```

3. Note the printed address. It starts with `https://` and ends in `.ts.net`, and it stays the same after a restart.

### With a domain on Cloudflare: Cloudflare Tunnel

1. Follow [Cloudflare’s guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) to create a tunnel and install its connector on this PC.
2. Choose the public name, for example `https://pc.example.com`.
3. Enter `http://127.0.0.1:24026` as the service address.

**Check:** You know your address starting with `https://`. It does not have to open yet. Anyone can call it, but Ilson refuses every connection that was not approved on this PC.

## 5. Save the address

1. Under **First-time setup**, click the **Public address** button.
2. Enter your address and click **Review address**. Leave out `/mcp`.
3. Read the address once more and click **Save address**. It cannot be changed after the first start of the server.

**Check:** You see **The address was saved**.

## 6. Start the server

On **Overview**, click **Start server**.

**Check:** It changes to **Server running**. If not, see [If the server does not start](#if-the-server-does-not-start).

## 7. Add it to ChatGPT

1. On Ilson’s **Overview**, copy the **MCP address**. It starts with `https://` and ends in `/mcp`.
2. In [ChatGPT Plugins](https://chatgpt.com/plugins), click **+ → Add custom MCP server**.
3. Enter `ilson` as the name, the copied address as **Server URL** and choose **OAuth**. Leave the rest empty.
4. Back in Ilson, click **Overview → Accept a connection → Accept for 5 minutes** and confirm.
5. Read ChatGPT’s risk warning and click **Create as a plugin**.

**Check:** A sign-in page with a code opens. Keep it open and go on.

## 8. Approve the connection

1. Enter the code from the sign-in page in Ilson’s **Accept a connection** window. Do not write it anywhere else.
2. Name the connection and choose its access.
   - **Full access** (the default) reads and changes every file on this PC and runs commands in your Windows account.
   - To open one folder only, choose **Workspace** or **Read only** and enter that folder. [Access](access.md) explains the differences.
3. Click **Review approval** and check that the redirect target is `chatgpt.com`.
4. If it is, click **Approve connection**.
5. Return to ChatGPT, finish signing in and install the plugin.

**Check:** The new connection appears in Ilson under **Connections and access**.

## 9. Hand over the first task

1. Open a new chat in ChatGPT.
2. Select `@ilson` and send “Create hello.txt in the work folder, read it again and tell me what it says.”

**Check:** You get an answer, and Ilson’s **Activity** shows what was done. Ilson is installed.

What an agent reads can end up in its chat. Keep secrets out of the folders you open.

## When something is in the way

### If the server does not start

- **The public address is missing:** Repeat step 5. With an earlier data folder, enter the address it was first used with.
- **Another program uses the port:** Close that program, or choose another number under **Settings → Local forwarding port** and use the same number in step 4.
- **The settings are invalid:** Correct `config.json` in the data folder. Do not delete `state.db`, which holds connections and permissions.
- **No reason is shown:** Run the command below in PowerShell in the installation folder. If that does not tell you, read the end of `engine.jsonl` in the data folder.

```powershell
.\node.exe src/cli.ts up
```

The data folder is normally `%USERPROFILE%\.ilson`. **About Ilson** shows the exact place.

### If ChatGPT cannot connect

- **The five minutes are over:** Click **Accept a connection** again and retry in ChatGPT.
- **There is no menu to add it:** On the older interface it is **Settings → Apps → Create**. If that is missing too, check the [permissions of your account or workspace](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
- **The address cannot be reached:** Check that Ilson says **Server running** and that the tunnel from step 4 is on. A new address can take a few minutes to spread.

## What to do next

- Open your own skills and MCP servers to the agent: [Catalogs](../CATALOG.md)
- Narrow or change access: [Access](access.md)
- Practise giving and taking back one read-only folder, or connect from the command line: [Practise with read-only access](practice.md)
- Update, move or remove: [portable guide](../manager/README.md#portable-zip)
