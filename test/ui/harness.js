// Runs one scenario against the real app: hidden windows, a throwaway profile,
// no network and no tool downloads. Started by ui.test.js, one process each.
const electron = require('electron');
const Module   = require('module');
const path     = require('path');

process.on('unhandledRejection', (err) => { console.error('unhandled:', err); });
const { app } = electron;
app.setPath('userData', process.env.SOIL_TEST_DATA);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');

// Electron recognises its own windows by constructor name, so keep that name
const HiddenWindow = class BrowserWindow extends electron.BrowserWindow {
  constructor (opts = {}) {
    super({ ...opts, show: false, webPreferences: { ...opts.webPreferences, backgroundThrottling: false } });
  }
  show () {}
  maximize () {}
};
// Anything the page itself reports: CSP violations, failed loads, exceptions
const problems = [];
app.on('web-contents-created', (_e, wc) => wc.on('console-message', (e) => {
  if (e.level === 'error' && !/overleaf\.com/.test(e.message + e.sourceId)) problems.push(e.message);
}));

const fakeElectron = new Proxy({}, {
  get: (_t, key) => (key === 'BrowserWindow' ? HiddenWindow : electron[key]),
  has: (_t, key) => key in electron
});
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'electron' ? fakeElectron : load.call(this, request, ...rest);
};

// SOIL_TEST_APP runs the tests against a packaged app (…/resources/app.asar)
const root = process.env.SOIL_TEST_APP || path.join(__dirname, '..', '..');
const src  = (file) => path.join(root, 'src', file);
const { ToolManager } = require(src('tool-manager.js'));
const { SyncEngine }  = require(src('sync-engine.js'));
const control = { online: true };
ToolManager.prototype.ensureTools  = async () => {
  if (process.env.SOIL_TEST_SCENARIO === 'setupCanBeSkipped') throw new Error('download failed (HTTP 404)');
};
SyncEngine.prototype._checkNetwork = async () => control.online;
if (process.env.SOIL_TEST_TEX) Object.defineProperty(ToolManager.prototype, 'texBinDir', { get: () => process.env.SOIL_TEST_TEX });

require(src('main.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function until (check, what, timeout = 15000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(50);
  }
}

function makePage (win) {
  const run = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const page = {
    win, run, sleep, until, control, app, problems,
    log   : () => run(() => document.getElementById('log-content').textContent),
    text  : (sel) => run(s => document.querySelector(s).textContent, sel),
    click : (sel) => run(s => { document.querySelector(s).click(); }, sel),
    hidden: (sel) => run(s => document.querySelector(s).classList.contains('hidden'), sel),
    editor: () => run(() => monaco.editor.getEditors()[0].getValue()),
    type  : (text) => run((t) => {
      const editor = monaco.editor.getEditors()[0], model = editor.getModel();
      const line = model.getLineCount(), col = model.getLineMaxColumn(line);
      editor.executeEdits('test', [{ range: new monaco.Range(line, col, line, col), text: t }]);
    }, text),
    replace: (from, to, isRegex = false) => run((f, t, r) => {
      const editor = monaco.editor.getEditors()[0], model = editor.getModel(), text = model.getValue();
      const match = r ? new RegExp(f).exec(text) : { 0: f, index: text.indexOf(f) };
      const range = monaco.Range.fromPositions(model.getPositionAt(match.index), model.getPositionAt(match.index + match[0].length));
      editor.executeEdits('test', [{ range, text: t }]);
    }, from, to, isRegex),
    autoCompile: (mode) => run((m) => {
      const el = document.getElementById('auto-compile-select');
      el.value = m;
      el.dispatchEvent(new Event('change'));
    }, mode),
    async open (dir) {
      await page.autoCompile('off');
      await run(d => window.soil.openProjectDir(d), dir);
      await until(async () => (await page.log()).includes('Project loaded: ' + dir), 'project to load');
      await sleep(700);
    }
  };
  return page;
}

app.whenReady().then(async () => {
  let code = 0;
  try {
    const win  = await until(() => electron.BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window');
    const page = makePage(win);
    await until(() => page.log().then(t => t.includes('Soil is ready')).catch(() => false), 'renderer');
    await require('./scenarios')[process.env.SOIL_TEST_SCENARIO](page, JSON.parse(process.env.SOIL_TEST_INPUT));
  } catch (err) {
    console.error(err.stack || err);
    code = 1;
  }
  app.exit(code);
});
