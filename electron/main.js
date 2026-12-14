'use strict';
// The app shell: a real window for Writing App, with no browser involved.
// Run by runtime/electron.exe (see "Writing App.bat").
//
// What "clean" means here:
//  - The window's session is memory-only. Cookies, storage and cache are never
//    written to disk, and the page doesn't use them anyway.
//  - The folder Electron insists on having for itself is a temporary one that
//    is deleted when the app closes.
//  - The window can only talk to the app's own local server. Every other
//    address is blocked, so nothing typed here can leave through the window.
//  - Spell checking uses the checker built into Windows, on this computer.
const { app, BrowserWindow, Menu, dialog, session, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PREFIX = 'writing-app-shell-';

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); } catch (e) { /* swept on the next start */ }
}
// Clear temporary folders left by earlier sessions that didn't get to tidy up.
for (const name of fs.readdirSync(os.tmpdir())) {
  if (!name.startsWith(PREFIX)) continue;
  const dir = path.join(os.tmpdir(), name);
  let owner = 0;
  try { owner = Number(fs.readFileSync(path.join(dir, 'owner.pid'), 'utf8')); } catch (e) { /* no marker: stale */ }
  if (!owner || !alive(owner)) removeDir(dir);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
fs.writeFileSync(path.join(scratch, 'owner.pid'), String(process.pid));
app.setPath('userData', scratch);
app.setPath('sessionData', scratch);
app.setPath('crashDumps', path.join(scratch, 'crashes'));
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');

process.env.WRITING_APP_EMBEDDED = '1';
// Said plainly in the App tab when the window was started without its sandbox
// (the Linux launcher does that when the system refuses the sandbox).
if (app.commandLine.hasSwitch('no-sandbox')) process.env.WRITING_APP_NO_SANDBOX = '1';
const server = require('../server.js');

// After an update the app restarts itself on the new files.
server.hooks.restart = () => { app.relaunch(); app.quit(); };
server.hooks.openPath = (folder) => shell.openPath(folder);

let win = null;
let tidied = false;
function tidy() {
  if (tidied) return;
  tidied = true;
  try { server.shutdown(); } catch (e) { /* nothing left to stop */ }
}

function createWindow(url) {
  const ses = session.fromPartition('writing-app'); // no "persist:" prefix, so it lives in memory only
  ses.setPermissionRequestHandler((wc, permission, done) => done(false));
  ses.webRequest.onBeforeRequest((details, done) => {
    const ok = details.url.startsWith(`${url}/`) || details.url === url || details.url.startsWith('devtools://') || details.url.startsWith('data:');
    done({ cancel: !ok });
  });
  // Windows checks spelling itself. Point the "fetch a dictionary" address at this
  // app so the shell can never go to the internet for one, whatever the language.
  ses.setSpellCheckerDictionaryDownloadURL(`${url}/no-dictionary/`);
  session.defaultSession.setSpellCheckerDictionaryDownloadURL(`${url}/no-dictionary/`);
  if (process.platform !== 'win32' && process.platform !== 'darwin') { ses.setSpellCheckerEnabled(false); session.defaultSession.setSpellCheckerEnabled(false); }

  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 760, minHeight: 520,
    title: 'Writing App', backgroundColor: '#22272d', autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'public', 'icon.png'),
    webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, to) => { if (!to.startsWith(url)) event.preventDefault(); });
  win.webContents.on('context-menu', (event, p) => {
    const items = [];
    for (const word of (p.dictionarySuggestions || []).slice(0, 6)) items.push({ label: word, click: () => win.webContents.replaceMisspelling(word) });
    if (items.length) items.push({ type: 'separator' });
    if (p.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    else if (p.selectionText) items.push({ role: 'copy' });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.on('closed', () => { win = null; });
  win.loadURL(url);
}

// A small menu, hidden until Alt is pressed, so the usual editing and zoom keys work.
Menu.setApplicationMenu(Menu.buildFromTemplate([
  { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'toggleDevTools' }] },
  { label: 'App', submenu: [{ role: 'quit' }] },
]));

app.whenReady().then(async () => {
  try {
    const { url } = await server.ready;
    createWindow(url);
  } catch (e) {
    dialog.showMessageBoxSync({
      type: e.code === 'EADDRINUSE' ? 'info' : 'error', title: 'Writing App',
      message: e.code === 'EADDRINUSE' ? 'Writing App is already running.' : `Writing App couldn't start.\n\n${e.message}`,
      detail: e.code === 'EADDRINUSE' ? `Look for its window on the taskbar. (Port ${server.port} is in use.)` : undefined,
    });
    app.quit();
  }
});

app.on('window-all-closed', () => { tidy(); app.quit(); });
app.on('before-quit', tidy);
app.on('quit', () => {
  tidy();
  // The shell writes a few last files as it closes, so the temporary folder is
  // removed by a short-lived helper once this process has fully gone.
  try {
    const script = "const fs=require('fs');const [dir,pid]=process.argv.slice(-2);let n=0;const t=setInterval(()=>{let up=true;try{process.kill(Number(pid),0)}catch(e){up=e.code==='EPERM'}if(up&&++n<60)return;try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:250})}catch(e){}if(!fs.existsSync(dir)||n>80)clearInterval(t);n++},250)";
    require('child_process').spawn(process.execPath, ['-e', script, scratch, String(process.pid)], {
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), detached: true, stdio: 'ignore', windowsHide: true,
    }).unref();
  } catch (e) { /* the sweep at the next start will get it */ }
});
