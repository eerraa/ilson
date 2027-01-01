# Install Ilson

**English** | [한국어](start.ko.md)

[Ilson](../README.md) · [Install](start.md) · [Access](access.md) · [Agent guide](agent.md) · [Operations](operations.md)

Follow the steps from top to bottom. When you see what **Check** describes, go on to the next one. You need 64-bit Windows and ChatGPT or another MCP client to connect.

You can also [let an agent do it](install-agent.md).

## 1. Download

Click [Ilson-0.1.15-portable-windows-x64.zip](https://github.com/eerraa/ilson/releases/download/v0.1.15/Ilson-0.1.15-portable-windows-x64.zip).

**Check:** The ZIP is in your Downloads folder.

## 2. Extract

1. Right-click the ZIP and choose **Extract All**.
2. At the end of the destination, change `Downloads\Ilson-0.1.15-portable-windows-x64` to `Apps`.
3. Click **Extract**.

**Check:** `Apps` now has a folder `Ilson` with `Ilson.exe` in it. If Windows hides extensions, it shows as `Ilson` with the type **Application**. Ilson runs from this folder, so keep it.

## 3. Start Ilson

1. Double-click `Ilson.exe`.
2. If **Windows protected your PC** appears, choose **More info → Run anyway**. It can appear because Ilson has no publisher signature. Do this only for a file from the link in step 1.

**Check:** **Ilson Manager** opens in your browser and shows **First-time setup**. This page opens only on this PC. Your browser is remembered for 30 days, so once the server runs in step 6, a bookmark of `http://127.0.0.1:24025` opens it as well.

## 4. Get a public address

An agent in the cloud needs an address starting with `https://` to reach this PC. Under **First-time setup**, click the **Public address** button. Follow **only one** of these two. If you already have an address that leads to `http://127.0.0.1:24026`, choose **My own HTTPS address**, enter it without `/mcp` and go on with step 5. If you cannot or do not want to publish an address, connect ChatGPT [through an OpenAI tunnel](#without-a-public-address-openai-secure-mcp-tunnel) instead of steps 4 to 8.

### Without a domain: Tailscale

**Tailscale Funnel (recommended)** is already selected. The window always shows the one thing that is missing and goes on by itself when it is done.

1. Click **Download Tailscale**, install it and sign in. You can create an account there.
2. Read what becomes public, tick the box and click **Make public**. [More about Tailscale Funnel](#about-tailscale-funnel)
3. The first time, click **Approve in the browser**, approve it at Tailscale, and click **Make public** again.
4. The window shows your address, which ends in `.ts.net`.

### With a domain on Cloudflare: Cloudflare Tunnel

1. Follow [Cloudflare’s guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) to create a tunnel and install its connector on this PC. Enter `http://127.0.0.1:24026` as the service address.
2. In Ilson, choose **Cloudflare Tunnel (advanced)** and enter the public name of the tunnel, for example `https://pc.example.com`. Leave out `/mcp`.

**Check:** The window shows your address, starting with `https://`. Anyone can call it, but Ilson refuses every connection that was not approved on this PC.

## 5. Save the address

Read the address once more and click **Save address**. You can [move to another address](operations.md#move-to-another-public-address) later, but then every connection has to sign in again.

**Check:** You see your address under **The address was saved**.

## 6. Start the server and accept a connection

In the same window, click **Start the server and connect ChatGPT**. Ilson starts the server and opens **New connection**. It accepts a new connection for five minutes from then. A connection tried before that is refused.

If you closed the window, click **New connection** under **First-time setup** on **Overview**.

**Check:** The window shows an address that starts with `https://` and ends in `/mcp`, and the time left. If the server does not start, see [If the server does not start](#if-the-server-does-not-start).

## 7. Add it to ChatGPT

Leave the **New connection** window open. If the button next to the address says **Copied**, the address is already copied. If it still says **Copy address**, click it, or select the address and copy it yourself.

1. In [ChatGPT Plugins](https://chatgpt.com/plugins), click **Add** (or **+**) and choose **Add custom MCP server**.
2. Enter `ilson` as the name, the copied address as **Server URL** and choose **OAuth**. Leave the rest empty.
3. Read ChatGPT’s risk warning and click **Create as a plugin**.

**Check:** A sign-in page with a six-digit number opens. Keep it open and go on.

## 8. Allow the connection

1. Check that the number in Ilson’s **New connection** window is the one on the sign-in page.
2. Look at the connection name and its access. Leave them if they suit you. The list holds the free names from `dot1` to `dot99`; for an app that is not a Dot, **Type a name…** at its end takes any other. A **Memo** can say which account it is; it stays on this PC.
   - **Full access** reads and changes every file on this PC and runs commands in your Windows account. It is preselected for the first connection, and your last choice after that.
   - To open one folder only, choose **Workspace** or **Read only** and enter that folder under **Advanced**. [Access](access.md) explains the differences.
3. If the numbers match, click the button with the name, such as **Allow as dot1**. The sign-in page goes on by itself.
4. In ChatGPT, install the plugin, then refresh the tools or open a new chat.

**Check:** The new connection appears in Ilson under **Connections and access**.

## 9. Hand over the first task

1. Open a new chat in ChatGPT.
2. Select `@ilson` and send “Create hello.txt in the work folder, read it again and tell me what it says.” If you approved **Read only**, it rightly cannot create a file. Send “Show me what is in the work folder” instead.

**Check:** You get an answer, and Ilson’s **Activity** shows what was done. Ilson is installed.

To have Ilson start with your PC, turn on **Settings → General → Automatic start** in Ilson. While it is off, open `Ilson.exe` after a restart of the PC and click **Start server**.

What an agent reads can end up in its chat. Keep secrets out of the folders you open.

## When something is in the way

### If the server does not start

- **The public address is missing:** Repeat step 5. If earlier connections remain, enter the address they were made with again, or a new one to [move the connections](operations.md#move-to-another-public-address).
- **Another program uses the port:** Close that program, or choose another number under **Settings → Local forwarding port**. With Tailscale, the window then offers to use the new port. With another tunnel, enter the same number there. Without the manager, run a command such as `.\node.exe src/cli.ts config set port 24030` in the installation folder.
- **The settings are invalid:** Correct `config.json` in the data folder. Do not delete `state.db`, which holds connections and permissions.
- **Ilson cannot write to its data folder:** Check that its drive is connected, that your Windows account may change the folder and everything in it (**Properties → Security**), and that none of its files is read-only. This can happen after the folder was restored from a backup or copied from another Windows account.
- **`state.db` is damaged:** Quit Ilson and restore the data folder from a backup. Without one, move every file whose name begins with `state.db` to another folder. Ilson then starts anew, and all connections have to be made again.
- **No reason is shown:** Run the command below in PowerShell in the installation folder. If that does not tell you, read the end of `engine.jsonl` in the data folder.

```powershell
.\node.exe src/cli.ts up
```

The data folder is normally `%USERPROFILE%\.ilson`. **About Ilson** shows the exact place. To back it up, shut down the server, quit the manager and copy the whole folder.

### If an agent says that Ilson does not answer

Run `.\node.exe src/cli.ts connections --json` in the installation folder. For each connection, `lastCallAt` is when its last call went well, and `lastFailure` is when one was last refused or cut off, with its HTTP status. If neither has changed since the agent tried, the call never reached this PC: check the tunnel, or try again later. `engine.jsonl` in the data folder notes refused calls as well.

### If the address window does not go on

- **It says that Tailscale does not answer:** Open **Tailscale** from the Start menu. Its icon next to the clock shows whether it is connected.
- **Another program uses port 443:** Tailscale makes a whole port public, so Ilson never adds itself to a port in use. A page only for your own devices works on any port: move it to 8443 in that program (T3 Code: `--tailscale-serve-port 8443`). If the other program has to be public on 443 itself, use Cloudflare Tunnel, an address of your own or [an OpenAI tunnel](#without-a-public-address-openai-secure-mcp-tunnel) for Ilson.
- **You approved it, but the window still asks:** Click **Make public** again. If your Tailscale network belongs to an organization, its administrator may have to allow Funnel, and port 443 for it.
- **This PC has another name in Tailscale now:** The address changed with the name. Publish the new one and save it. Your connections move along.

### If ChatGPT cannot connect

- **ChatGPT says that some app settings were rejected:** This happens while Ilson accepts no new connection. Click **New connection** on Ilson’s **Overview**, then **Create as a plugin** in ChatGPT again.
- **The five minutes are over:** Click **Start again** in the window and retry in ChatGPT. You can click it from one minute left on; a waiting request then goes on.
- **There is no menu to add it:** On the older interface it is **Settings → Apps → Create**. If that is missing too, check the [permissions of your account or workspace](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
- **The address cannot be reached:** Check that Ilson says **Server running**. On **Overview**, the **Address** card says if Tailscale no longer leads here. With another tunnel, check that it is on. A new address can take about 10 minutes to spread.
- **You deleted the connector in ChatGPT:** First open the connection in Ilson under **Connections and access** and click **Reconnect…**. Within the five minutes of that window, create the connector in ChatGPT again with the same address and compare the numbers. Its name, access and records stay.

## About Tailscale Funnel

| Question | Answer |
|---|---|
| What becomes public? | Ilson’s sign-in page and its connection address, nothing else. The manager and your files are not on it. |
| Who can get in? | Anyone on the internet can open the sign-in page. Only connections that you allowed on this PC get further. |
| What can others see? | The name of the PC in the address. It goes into public certificate records and stays there for ever. If you mind, rename the PC in Tailscale before you publish. |
| Which port does it use? | 443. Funnel also offers 8443 and 10000, but ChatGPT does not call those. |
| Is it reliable? | Tailscale calls Funnel a beta. It limits the bandwidth and does not say how much. Ilson’s calls are small. |
| What does it cost? | Tailscale has a free plan for non-commercial use. For work, check their [plans](https://tailscale.com/pricing) and [terms](https://tailscale.com/terms). |
| What if I shut down Ilson? | The address stays public but nobody answers. If another program then uses port `24026`, that program is public. To end it, click **Stop being public…** under **Settings → Public address**. |
| Does Madang need it too? | No. Madang needs no tunnel, takes no Funnel port and does not depend on how Ilson is reached. |

## Without a public address: OpenAI Secure MCP Tunnel

Tailscale Funnel stays the recommended way. Choose this one if you cannot or do not want to publish anything, for example because another program needs port 443. It works with ChatGPT only. This PC opens a connection out to OpenAI, and nothing on it can be reached from the internet.

> **There is no sign-in.** Everyone in ChatGPT who may use the tunnel or its plugin works on this PC with the access of that connection. Attach only your own workspace to the tunnel, and do not share the plugin.

1. In Ilson, open the **Public address** window, choose **OpenAI Secure MCP Tunnel** and click **Connect through a tunnel…**.
2. On OpenAI’s [Tunnels page](https://platform.openai.com/settings/organization/tunnels), create a tunnel and attach your ChatGPT workspace. Paste its ID into Ilson.
3. On the [API keys page](https://platform.openai.com/settings/organization/api-keys), create a key with **Restricted** permissions and only **Tunnels: Read** and **Use**. Paste it into Ilson.
4. Set the name and the access, read the notes, tick the box and click **Make the connection**. If the server is off, click **Start server**.
5. In [ChatGPT Plugins](https://chatgpt.com/plugins), click **+ → Add custom MCP server**. Choose **Tunnel** with your tunnel, and **No authentication**.

**Check:** The window says **Connected**, and ChatGPT shows Ilson’s tools.

- **More accounts:** Each tunnel is one connection with its own name, access and records. Make a tunnel for each.
- **Limits:** 120 seconds and 10 MiB for each call, and 600 calls a minute. Everything passes through OpenAI’s tunnel service.
- **The key:** Windows encrypts it for your account. A copy of the data folder contains it in that form, and it works only on this PC and account. After a move to another PC, click **Change tunnel key…** in the connection.
- **To end it:** Delete the connection in Ilson. That stops the tunnel and removes the key from this PC. Delete the tunnel and the key at OpenAI too.
- **Behind a proxy:** The tunnel uses the proxy from `HTTPS_PROXY`, not the one in the Windows settings.

## What to do next

- Open your own skills and MCP servers to the agent: [Catalogs](../CATALOG.md)
- Narrow or change access: [Access](access.md)
- Practise giving and taking back one read-only folder, or connect from the command line: [Practise with read-only access](practice.md)
- Update, move or remove: [portable guide](../manager/README.md#portable-zip)
