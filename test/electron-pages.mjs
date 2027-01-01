// Runs inside Electron, started by browser.ts: pages without a window, each visitor with a store of its own, steered by
// the test through the protocol calls it would send to a browser.
import {app, BrowserWindow, session} from 'electron';
import {connect} from 'node:net';
import {createInterface} from 'node:readline';

const {port, secret, names} = JSON.parse(process.env.ILSON_TEST_PAGES);
app.on('window-all-closed', () => {});
const plainAgent = app.userAgentFallback.replace(/ (?!Mozilla|AppleWebKit|Chrome|Safari)[\w.-]+\/[\d.]+(?= Chrome\/)/g, '').replace(/ Electron\/[\d.]+/, '');
app.userAgentFallback = plainAgent;

const pages = new Map(), stores = new Map();
let next = 0;
const socket = connect(port, '127.0.0.1');
const say = value => socket.write(JSON.stringify(value) + '\n');
socket.on('close', () => app.exit(0));
socket.on('error', () => app.exit(0));

function look(window) {
  return {show: false, width: 1280, height: 900, skipTaskbar: true, focusable: false,
    webPreferences: {offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, session: window}};
}
async function store() {
  const id = 'visitor' + ++next, s = session.fromPartition(id);
  // Nothing leaves the PC: every other address goes to a closed port.
  await s.setProxy({proxyRules: 'http://127.0.0.1:9', proxyBypassRules: ['<-loopback>', '127.0.0.1', ...names].join(';')});
  s.setPermissionRequestHandler((_, wanted, answer) => answer(/^clipboard/.test(wanted)));
  s.on('will-download', event => event.preventDefault());
  stores.set(id, s);
  return id;
}
async function adopt(window) {
  const id = 'page' + ++next, contents = window.webContents;
  pages.set(id, window);
  contents.debugger.attach('1.3');
  contents.debugger.on('message', (_, method, params) => say({method, params, sessionId: id}));
  contents.setWindowOpenHandler(() => ({action: 'allow', overrideBrowserWindowOptions: look(contents.session)}));
  // Electron asks nobody when a page wants to be left with a question; it just stays. Here the page is left, and the test is told.
  contents.on('will-prevent-unload', event => {
    event.preventDefault();
    say({method: 'Page.javascriptDialogOpening', params: {type: 'beforeunload', message: ''}, sessionId: id});
  });
  contents.on('did-create-window', child => { adopt(child); });
  window.on('closed', () => pages.delete(id));
  // The page behaves as the one in front, though no window ever is.
  await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled: true});
  return id;
}
const calls = {
  'Browser.getVersion': () => ({userAgent: plainAgent}),
  'Browser.close': () => { for (const w of pages.values()) w.destroy(); setTimeout(() => app.exit(0), 50); return {}; },
  'Target.createBrowserContext': async () => ({browserContextId: await store()}),
  'Target.disposeBrowserContext': async ({browserContextId}) => { const s = stores.get(browserContextId); stores.delete(browserContextId); await s?.clearStorageData(); return {}; },
  'Target.createTarget': async ({url, browserContextId}) => {
    const window = new BrowserWindow(look(stores.get(browserContextId) ?? stores.get(await store())));
    await window.loadURL('about:blank');
    const targetId = await adopt(window);
    if (url && url !== 'about:blank') window.loadURL(url).catch(() => {});
    return {targetId};
  },
  'Target.attachToTarget': ({targetId}) => ({sessionId: targetId}),
  'Target.closeTarget': ({targetId}) => { pages.get(targetId)?.destroy(); return {success: true}; },
  'Target.getTargets': () => ({targetInfos: [...pages].map(([targetId, w]) => ({type: 'page', targetId, url: w.webContents.getURL(), title: w.webContents.getTitle()}))}),
};
async function answer({method, params, session: page}) {
  if (!page) {
    if (!calls[method]) throw new Error(`${method} is not available here`);
    return calls[method](params);
  }
  const window = pages.get(page);
  if (!window || window.isDestroyed()) throw new Error('No such page');
  return window.webContents.debugger.sendCommand(method, params);
}
// Not awaited here: Electron gets ready only after this file has run to its end.
app.whenReady().then(() => {
  say({secret});
  createInterface({input: socket}).on('line', line => {
    const call = JSON.parse(line);
    answer(call).then(result => say({id: call.id, result: result ?? {}}), error => say({id: call.id, error: String(error?.message ?? error)}));
  });
});
