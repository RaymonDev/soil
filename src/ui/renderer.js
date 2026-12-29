// ─────────────────────────────────────────────────────────────
//  Soil — Renderer (Monaco + PDF.js + UI wiring)
// ─────────────────────────────────────────────────────────────

// ── State ────────────────────────────────────────────────────
let monacoEditor = null;
let currentFile  = null;
let projectFiles = [];
let pdfDoc       = null;
let pdfUrl       = null;   // document being shown
let pdfPage      = 1;
let pdfZoom      = null;   // null fits the page to the pane
let pendingSave  = null;
let projectDir   = null;
let pdfjsLib     = null;

// Auto-compile state
let autoCompileMode = 'normal';  // 'off', 'normal', 'fast'
let compileTimer    = null;
let _compileRunning = 0;         // number of compile calls in flight
let _pushingNow     = false;     // true during push+commit (suppresses auto-compile)

// Monaco decoration IDs
let errorDecorationIds  = [];
let gutterDecorationIds = [];

const SAVE_DEBOUNCE = 800; // ms

// Editor and PDF libraries ship with the app — never load them from the network
const LIBS = new URL('../../node_modules/', window.location.href).href;

// Document being edited. Every save goes to the project and path the text was
// loaded from, never to whatever happens to be open by the time it is written.
let _doc         = null;       // { dir, path, encoding, diskContent }
let _dirty       = false;      // editor has edits that are not on disk yet
let _editVersion = 0;          // bumped on every user edit
let _openSeq     = 0;          // only the latest openFile() call may win
let _settingText = false;      // true while Soil itself replaces the editor text
let _saveQueue   = Promise.resolve(true);

// ── Theme ────────────────────────────────────────────────────
const $themeToggle = document.getElementById('theme-toggle');
const prefersDark  = window.matchMedia('(prefers-color-scheme: dark)');
let _currentTheme  = localStorage.getItem('soil-theme') || 'system';

const isDark = () => (_currentTheme === 'system' ? prefersDark.matches : _currentTheme === 'dark');

/** Current value of a colour from style.css, as #rrggbbaa */
function cssColor (name) {
  const probe = cssColor.probe ??= document.body.appendChild(Object.assign(document.createElement('i'), { hidden: true }));
  probe.style.color = `var(${name})`;
  const [r, g, b, a = 1] = getComputedStyle(probe).color.match(/[\d.]+/g).map(Number);
  return '#' + [r, g, b, a * 255].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
}

function applyTheme (theme) {
  _currentTheme = theme;
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;

  $themeToggle.querySelectorAll('.theme-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.theme === theme);
    btn.setAttribute('aria-pressed', btn.dataset.theme === theme);
  });
  window.soil.setWindowTheme(theme, cssColor('--text').slice(0, 7));
  if (typeof monaco !== 'undefined') applyEditorTheme();
}

/** The editor uses the same colours as the rest of the app */
function applyEditorTheme () {
  const ink = (name) => cssColor(name).slice(1, 7);
  monaco.editor.defineTheme('soil', {
    base: isDark() ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      { token: '', foreground: ink('--text') },
      { token: 'heading', foreground: ink('--text'), fontStyle: 'bold' },
      { token: 'keyword', foreground: ink('--code-command') },
      { token: 'type', foreground: ink('--code-env') },
      { token: 'string', foreground: ink('--code-math') },
      { token: 'comment', foreground: ink('--code-comment'), fontStyle: 'italic' },
      { token: 'delimiter', foreground: ink('--code-brace') }
    ],
    colors: {
      'editor.background': cssColor('--sheet'),
      'editorGutter.background': cssColor('--sheet'),
      'editor.foreground': cssColor('--text'),
      'editorCursor.foreground': cssColor('--accent'),
      'editor.lineHighlightBackground': cssColor('--hover'),
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': cssColor('--code-select'),
      'editor.inactiveSelectionBackground': cssColor('--hover'),
      'editor.selectionHighlightBackground': cssColor('--accent-wash'),
      'editor.wordHighlightBackground': cssColor('--hover'),
      'editorBracketMatch.background': cssColor('--accent-wash'),
      'editorBracketMatch.border': '#00000000',
      'editorBracketHighlight.foreground1': cssColor('--code-brace'),
      'editorBracketHighlight.foreground2': cssColor('--code-env'),
      'editorBracketHighlight.foreground3': cssColor('--info'),
      'editorIndentGuide.background1': cssColor('--line'),
      'editorIndentGuide.activeBackground1': cssColor('--field'),
      'editorLineNumber.foreground': cssColor('--code-lineno'),
      'editorLineNumber.activeForeground': cssColor('--text-2'),
      'editorOverviewRuler.border': '#00000000',
      'editorWidget.background': cssColor('--raised'),
      'editorWidget.border': cssColor('--line'),
      'editorHoverWidget.background': cssColor('--raised'),
      'editorHoverWidget.border': cssColor('--line'),
      'input.background': cssColor('--sheet'),
      'focusBorder': cssColor('--accent'),
      'scrollbar.shadow': '#00000000',
      'widget.shadow': '#00000030'
    }
  });
  monaco.editor.setTheme('soil');
}

// Listen for system preference changes
prefersDark.addEventListener('change', () => {
  if (_currentTheme === 'system') applyTheme('system');
});

$themeToggle.addEventListener('click', (e) => {
  const btn = e.target.closest('.theme-btn');
  if (!btn) return;
  localStorage.setItem('soil-theme', btn.dataset.theme);
  applyTheme(btn.dataset.theme);
});

document.documentElement.dataset.platform = window.soil.platform;
if (window.soil.platform === 'darwin') {
  document.querySelectorAll('[title*="Ctrl+"]').forEach(el => { el.title = el.title.replace('Ctrl+', '⌘').replace('Shift+', '⇧'); });
  document.querySelectorAll('kbd').forEach(el => { if (el.textContent === 'Ctrl') el.textContent = '⌘'; });
}
applyTheme(_currentTheme);

// ── DOM refs ─────────────────────────────────────────────────
const $welcome       = document.getElementById('welcome-screen');
const $editor        = document.getElementById('editor-screen');
const $btnClone      = document.getElementById('btn-clone');
const $btnOpen       = document.getElementById('btn-open');
const $cloneDialog   = document.getElementById('clone-dialog');
const $gitUrl        = document.getElementById('git-url');
const $btnCloneGo    = document.getElementById('btn-clone-go');
const $btnCloneCancel= document.getElementById('btn-clone-cancel');
const $cloneStatus   = document.getElementById('clone-status');
const $fileSelect    = document.getElementById('file-select');
const $fileTree      = document.getElementById('file-tree');
const $btnCompile    = document.getElementById('btn-compile');
const $btnPush       = document.getElementById('btn-push');
const $btnPull       = document.getElementById('btn-pull');
const $autoCompile   = document.getElementById('auto-compile-select');
const $syncIndicator = document.getElementById('sync-indicator');
const $compileInd    = document.getElementById('compile-indicator');
const $pdfCanvas     = document.getElementById('pdf-canvas');
const $pdfPane       = document.getElementById('pdf-pane');
const $pdfViewer     = document.getElementById('pdf-viewer');
const $pdfPageInfo   = document.getElementById('pdf-page-info');
const $pdfZoomLevel  = document.getElementById('pdf-zoom-level');
const $logContent    = document.getElementById('log-content');
const $logHeader     = document.getElementById('log-header');
const $logPanel      = document.getElementById('log-panel');
const $btnNewFile    = document.getElementById('btn-new-file');
const $btnUploadFile = document.getElementById('btn-upload-file');
const $btnDownloadPdf= document.getElementById('btn-download-pdf');
const $btnBackProjects = document.getElementById('btn-back-projects');
const $projectName   = document.getElementById('project-name');
const $homeSheet     = document.querySelector('.home-sheet');
const $loginLabel    = document.getElementById('overleaf-login-label');

// Git token dialog
const $gitTokenDialog  = document.getElementById('git-token-dialog');
const $gitTokenInput   = document.getElementById('git-token-input');
const $gitTokenStatus  = document.getElementById('git-token-status');
const $btnTokenCancel  = document.getElementById('btn-token-cancel');
const $btnTokenSettings = document.getElementById('btn-token-settings');
const $btnTokenSave    = document.getElementById('btn-token-save');

// Offline banner & back-online dialog
const $offlineBanner     = document.getElementById('offline-banner');
const $offlineUnpushed   = document.getElementById('offline-unpushed');
const $backOnlineDialog  = document.getElementById('back-online-dialog');
const $backOnlineCount   = document.getElementById('back-online-count');
const $btnOnlineSync     = document.getElementById('btn-online-sync');
const $btnOnlineLater    = document.getElementById('btn-online-later');

// Network state
let _isOnline    = true;   // assume online until proven otherwise
let _gitEnabled  = false;  // set when project opens
let _loggedIn    = false;  // Overleaf session active

// Overleaf login & project browser
const $btnOverleafLogin = document.getElementById('btn-overleaf-login');
const $loginDialog      = document.getElementById('login-dialog');
const $btnLoginGo       = document.getElementById('btn-login-go');
const $btnLoginCancel   = document.getElementById('btn-login-cancel');
const $loginStatus      = document.getElementById('login-status');
const $projectBrowser   = document.getElementById('project-browser');
const $projectSearch    = document.getElementById('project-search');
const $projectList      = document.getElementById('project-list');
const $projectStatus    = document.getElementById('project-status');
const $btnRefreshProjects = document.getElementById('btn-refresh-projects');
const $btnLogout        = document.getElementById('btn-logout');
const $userIndicator    = document.getElementById('user-indicator');
const $userEmail        = document.getElementById('user-email');
const $btnEditorLogout  = document.getElementById('btn-editor-logout');

// Cached project data for search filtering
let allProjects = [];

// Setup overlay refs
const $setupOverlay = document.getElementById('setup-overlay');
const $setupMessage = document.getElementById('setup-message');
const $setupBar     = document.getElementById('setup-progress-bar');
const $btnRetrySetup = document.getElementById('btn-retry-setup');
const $btnSkipSetup  = document.getElementById('btn-skip-setup');

// Settings / Recent / Reset refs
const $btnSettings         = document.getElementById('btn-settings');
const $settingsDialog      = document.getElementById('settings-dialog');
const $settingsTokenDisplay = document.getElementById('settings-token-display');
const $settingsTokenRow    = document.getElementById('settings-token-row');
const $settingsTokenEdit   = document.getElementById('settings-token-edit');
const $settingsTokenInput  = document.getElementById('settings-token-input');
const $settingsTokenStatus = document.getElementById('settings-token-status');
const $btnSettingsTokenChange = document.getElementById('btn-settings-token-change');
const $btnSettingsTokenDelete = document.getElementById('btn-settings-token-delete');
const $btnSettingsTokenEditSave = document.getElementById('btn-settings-token-edit-save');
const $btnSettingsTokenEditCancel = document.getElementById('btn-settings-token-edit-cancel');
const $btnResetAll         = document.getElementById('btn-reset-all');
const $btnSettingsClose    = document.getElementById('btn-settings-close');
const $resetConfirmDialog  = document.getElementById('reset-confirm-dialog');
const $btnResetCancel      = document.getElementById('btn-reset-cancel');
const $btnResetConfirm     = document.getElementById('btn-reset-confirm');
const $recentProjects      = document.getElementById('recent-projects');
const $recentList          = document.getElementById('recent-list');

// AI / Ollama refs
const $btnAI               = document.getElementById('btn-ai');
const $aiPanel             = document.getElementById('ai-panel');
const $aiPanelClose        = document.getElementById('ai-panel-close');
const $aiModelSelect       = document.getElementById('ai-model-select');
const $aiMessages          = document.getElementById('ai-messages');
const $aiInput             = document.getElementById('ai-input');
const $aiSend              = document.getElementById('ai-send');
const $aiCancel            = document.getElementById('ai-cancel');
const $ollamaPromptDialog  = document.getElementById('ollama-prompt-dialog');
const $ollamaInstallDialog = document.getElementById('ollama-install-dialog');
const $btnOllamaYesOnce    = document.getElementById('btn-ollama-yes-once');
const $btnOllamaYesAlways  = document.getElementById('btn-ollama-yes-always');
const $btnOllamaNo         = document.getElementById('btn-ollama-no');
const $ollamaNeverAsk      = document.getElementById('ollama-never-ask');
const $btnOllamaGet        = document.getElementById('btn-ollama-get');
const $btnOllamaInstallClose = document.getElementById('btn-ollama-install-close');
const $settingsAiModel     = document.getElementById('settings-ai-model');
const $settingsAiStartup   = document.getElementById('settings-ai-startup');
const $settingsOllamaStatus = document.getElementById('settings-ollama-status');

// AI state
let _ollamaRunning  = false;
let _ollamaModels   = [];
let _ollamaPrefs    = { autoStart: 'ask', preferredModel: '', neverAsk: false };
let _aiStreaming     = false;      // true while streaming response
let _aiConversation = [];          // { role, content } array for chat context

// Compile errors panel
const $compileErrors = document.getElementById('compile-errors');
const $logTabs       = document.querySelectorAll('.log-tab');

// Local project map cache (overleaf project id → local dir)
let _localProjectMap = {};

// ── Helpers ──────────────────────────────────────────────────

function appendLog (msg, level = 'info') {
  const el = document.createElement('div');
  el.className = `log-line ${level}`;
  el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  $logContent.appendChild(el);
  $logContent.scrollTop = $logContent.scrollHeight;
}

/** One of the icons at the top of index.html */
function icon (name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  svg.setAttribute('class', 'icon');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function element (tag, className, ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

/** Status line with a dot: 'idle', 'ok', 'busy' or 'error' */
function setStatus (el, text, state = 'idle') {
  el.textContent = text;
  el.dataset.state = state;
}
const setSync = (text, state) => setStatus($syncIndicator, text, state);

/** Log something the user should see now, wherever they are looking */
function notify (msg, level = 'error') {
  appendLog(msg, level);
  const $toasts = document.getElementById('toasts');
  for (const old of $toasts.children) if (old.dataset.msg === msg) old.remove();
  const close = element('button', 'icon-btn', icon('x'));
  close.title = 'Dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  const toast = element('div', `toast ${level}`, icon(level === 'error' ? 'error' : 'warning'), element('p', '', msg), close);
  toast.dataset.msg = msg;
  close.addEventListener('click', () => toast.remove());
  setTimeout(() => toast.remove(), 10000);
  $toasts.append(toast);
}

function showScreen (name) {
  $welcome.classList.toggle('active', name === 'welcome');
  $editor.classList.toggle('active',  name === 'editor');
}

// ── Monaco setup ─────────────────────────────────────────────

function initMonaco () {
  return new Promise((resolve) => {
    require.config({
      paths: {
        vs: LIBS + 'monaco-editor/min/vs'
      }
    });

    require(['vs/editor/editor.main'], function () {
      // Register LaTeX language
      monaco.languages.register({ id: 'latex' });
      monaco.languages.setMonarchTokensProvider('latex', getLatexTokens());

      applyEditorTheme();

      monacoEditor = monaco.editor.create(
        document.getElementById('monaco-container'),
        {
          value: '% Open or clone a project to start editing',
          language: 'latex',
          theme: 'soil',
          fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
          fontSize: 14,
          lineHeight: 22,
          padding: { top: 6, bottom: 16 },
          lineNumbers: 'on',
          lineNumbersMinChars: 3,
          wordWrap: 'on',
          minimap: { enabled: false },       // the ruler on the right shows problems and changes
          overviewRulerBorder: false,
          hideCursorInOverviewRuler: true,
          glyphMargin: true,
          automaticLayout: true,
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          renderWhitespace: 'selection',
          bracketPairColorization: { enabled: true },
          tabSize: 2,
        }
      );

      // Save on content change (debounced) + auto-compile
      monacoEditor.onDidChangeModelContent(() => {
        if (_settingText) return;   // loading a file is not an edit
        scheduleSave();
        scheduleAutoCompile();
      });

      // Ctrl+S — save to disk only (no push)
      monacoEditor.addAction({
        id: 'soil-save',
        label: 'Save File',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
        run: async () => {
          if (currentFile && await flushSave()) appendLog(`Saved ${currentFile}`);
        }
      });

      // Compile shortcut
      monacoEditor.addAction({
        id: 'soil-compile',
        label: 'Compile LaTeX',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB],
        run: () => doCompile()
      });

      // Push + Commit shortcut
      monacoEditor.addAction({
        id: 'soil-push',
        label: 'Push + Commit',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS],
        run: () => doPushCommit()
      });

      resolve();
    });
  });
}

/** Return a Monarch tokenizer for LaTeX */
function getLatexTokens () {
  return {
    defaultToken: '',
    tokenPostfix: '.tex',
    tokenizer: {
      root: [
        [/(\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|title)\*?)(\s*)(\{)/, ['keyword', '', { token: 'delimiter', next: '@heading' }]],
        [/(\\(?:begin|end))(\s*)(\{)([^}]*)(\})/, ['keyword', '', 'delimiter', 'type', 'delimiter']],
        [/\\[a-zA-Z@]+\*?/, 'keyword'],      // commands
        [/\\\[/, { token: 'string', next: '@mathBrackets' }],
        [/\\\(/, { token: 'string', next: '@mathParens' }],
        [/\\./, 'keyword'],                 // escaped specials, line break
        [/%.*$/, 'comment'],                 // line comments
        [/\$\$/, { token: 'string', next: '@mathDisplay' }],
        [/\$/, { token: 'string', next: '@mathInline' }],
        [/[{}[\]&]/, 'delimiter'],
      ],
      heading: [
        [/\}/, { token: 'delimiter', next: '@pop' }],
        [/\{/, { token: 'delimiter', next: '@heading' }],
        [/\\(?:[a-zA-Z@]+|.)/, 'keyword'],
        [/%.*$/, 'comment'],
        [/\$/, { token: 'string', next: '@mathInline' }],
        [/[^\\{}$%]+/, 'heading'],
      ],
      math: [
        [/%.*$/, 'comment'],
        [/\\(?:[a-zA-Z@]+|.)/, 'string'],
        [/[^$\\%]+/, 'string'],
      ],
      mathInline  : [[/\$/, { token: 'string', next: '@pop' }], { include: '@math' }],
      mathDisplay : [[/\$\$/, { token: 'string', next: '@pop' }], { include: '@math' }],
      mathBrackets: [[/\\\]/, { token: 'string', next: '@pop' }], { include: '@math' }],
      mathParens  : [[/\\\)/, { token: 'string', next: '@pop' }], { include: '@math' }]
    }
  };
}

// ── PDF.js setup ─────────────────────────────────────────────

async function initPdfJs () {
  try {
    pdfjsLib = await import(LIBS + 'pdfjs-dist/build/pdf.min.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = LIBS + 'pdfjs-dist/build/pdf.worker.min.mjs';
  } catch (e) {
    appendLog('PDF.js failed to load: ' + e.message, 'error');
  }
}

/** Show a PDF. Recompiling the same document keeps the current page. */
async function loadPdf (url) {
  if (!pdfjsLib || !url) return;
  const seq = ++_pdfLoadSeq;
  try {
    const data = await fetch(url).then(r => r.arrayBuffer());
    const doc  = await pdfjsLib.getDocument({
      data,
      // Decoders and fonts for figures that need them
      wasmUrl: LIBS + 'pdfjs-dist/wasm/',
      iccUrl : LIBS + 'pdfjs-dist/iccs/',
      cMapUrl: LIBS + 'pdfjs-dist/cmaps/',
      standardFontDataUrl: LIBS + 'pdfjs-dist/standard_fonts/'
    }).promise;
    if (seq !== _pdfLoadSeq) { doc.loadingTask.destroy(); return; }   // newer PDF, or another project
    const old  = pdfDoc;
    pdfPage = url === pdfUrl ? Math.min(pdfPage, doc.numPages) : 1;
    pdfDoc  = doc;
    pdfUrl  = url;
    $pdfPane.classList.add('loaded');
    await renderPdfPage();
    old?.loadingTask.destroy();
  } catch (err) {
    appendLog('PDF load error: ' + err.message, 'error');
  }
}

/** Forget the PDF of the previous project */
function clearPdf () {
  _pdfLoadSeq++;
  _pdfRenderSeq++;
  _pdfRender?.cancel();
  pdfDoc?.loadingTask.destroy();
  pdfDoc = pdfUrl = null;
  pdfPage = 1;
  $pdfCanvas.width = $pdfCanvas.height = 0;
  $pdfPageInfo.textContent = '—';
  $pdfPane.classList.remove('loaded');
}

const PDF_100     = 96 / 72;   // CSS pixels per PDF point at 100%
let _pdfRender    = null;      // render in progress
let _pdfRenderSeq = 0;
let _pdfLoadSeq   = 0;

function pdfScale (page) {
  if (pdfZoom) return pdfZoom * PDF_100;
  const room = $pdfViewer.clientWidth - 32;   // its padding
  return Math.min(Math.max(room / page.getViewport({ scale: 1 }).width, 0.3), 2.5);
}

async function renderPdfPage () {
  if (!pdfDoc) return;
  const seq  = ++_pdfRenderSeq;
  const doc  = pdfDoc;
  const page = await doc.getPage(pdfPage).catch(err => { if (doc === pdfDoc) throw err; });
  if (seq !== _pdfRenderSeq) return;   // a newer request took over
  _pdfRender?.cancel();

  // Drawn out of sight at the screen's real resolution; the previous page stays
  // up until the new one is ready
  const scale   = pdfScale(page);
  const density = window.devicePixelRatio || 1;
  const vp      = page.getViewport({ scale: scale * density });
  const drawing = document.createElement('canvas');
  drawing.width  = Math.floor(vp.width);
  drawing.height = Math.floor(vp.height);
  const task = _pdfRender = page.render({ canvasContext: drawing.getContext('2d'), viewport: vp });
  try { await task.promise; } catch (err) {
    if (err?.name !== 'RenderingCancelledException') throw err;
    return;
  } finally {
    if (_pdfRender === task) _pdfRender = null;
  }
  if (seq !== _pdfRenderSeq) return;
  $pdfCanvas.width  = drawing.width;
  $pdfCanvas.height = drawing.height;
  $pdfCanvas.style.width = `${drawing.width / density}px`;
  $pdfCanvas.getContext('2d').drawImage(drawing, 0, 0);
  $pdfPageInfo.textContent = `${pdfPage} / ${doc.numPages}`;
  $pdfZoomLevel.textContent = `${Math.round(scale / PDF_100 * 100)}%`;
}

function turnPdfPage (by) {
  if (!pdfDoc || pdfPage + by < 1 || pdfPage + by > pdfDoc.numPages) return;
  pdfPage += by;
  $pdfViewer.scrollTop = 0;
  renderPdfPage();
}

function zoomPdf (by) {
  const shown = pdfZoom || parseInt($pdfZoomLevel.textContent, 10) / 100;
  pdfZoom = Math.min(3, Math.max(0.3, Math.round((shown + by) * 10) / 10));
  renderPdfPage();
}

let _fitTimer = null;
new ResizeObserver(() => {
  if (pdfZoom || !pdfDoc) return;
  clearTimeout(_fitTimer);
  _fitTimer = setTimeout(renderPdfPage, 80);
}).observe($pdfViewer);

// ── File I/O ─────────────────────────────────────────────────

const NOT_TEXT = /\.(png|jpe?g|gif|pdf|eps)$/i;

/** Editor text exactly as it should be written (keeps line endings and BOM) */
function editorText () {
  return monacoEditor.getModel().getValue(monaco.editor.EndOfLinePreference.TextDefined, true);
}

/** Replace the editor text without it counting as a user edit */
function setEditorText (text) {
  _settingText = true;
  try { monacoEditor.getModel().setValue(text); } finally { _settingText = false; }
}

function updateReadOnly () {
  monacoEditor.updateOptions({
    readOnly: !_doc || _pushingNow,
    readOnlyMessage: { value: _pushingNow ? 'Syncing with Overleaf — one moment…' : 'No editable file is open' }
  });
}

/**
 * Show the file as it is on disk now, e.g. after a sync brought in a co-author's
 * changes. Never replaces text the user has typed in the meantime.
 */
async function reloadDocument () {
  if (!_doc || _dirty) return;
  const doc = _doc, version = _editVersion;
  const res = await window.soil.readFile(doc.path);
  if (_doc !== doc || _dirty || _editVersion !== version || doc.dir !== projectDir) return;
  if (!res.ok) {
    notify(`${doc.path} no longer exists`, 'warn');
    closeDocument();
    return;
  }
  if (res.content === doc.diskContent) return;
  const view = monacoEditor.saveViewState();
  doc.encoding    = res.encoding;
  doc.diskContent = res.content;
  setEditorText(res.content);
  monacoEditor.restoreViewState(view);
}

/**
 * Run a Git operation that may rewrite project files. The editor is saved first,
 * read-only while it runs, and shows the result afterwards, so text from before
 * the sync can never overwrite what the sync brought in.
 */
async function withFilesLocked (operation) {
  if (_pushingNow) return { ok: false, error: 'Sync already in progress' };
  _pushingNow = true;
  try {
    updateReadOnly();
    clearTimeout(compileTimer);
    if (!(await flushSave())) return { ok: false, error: 'Your latest changes could not be saved' };
    if (_compileRunning) {
      appendLog('Waiting for compile to finish before syncing…');
      while (_compileRunning) await new Promise(r => setTimeout(r, 200));
    }
    const before = _doc?.diskContent;
    const result = await operation();
    await refreshFileTree();
    await reloadDocument();
    result.updated = _doc?.diskContent !== before;   // the sync brought in changes to this file
    refreshGutterDecorations();
    return result;
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    _pushingNow = false;
    updateReadOnly();
  }
}

/** Tell the user which files need a decision, and open the first one */
async function showConflict (result) {
  const files = result.files || [];
  setSync('Conflict', 'error');
  appendLog(result.error, 'warn');

  document.getElementById('conflict-message').textContent = result.error + '.';
  for (const id of ['conflict-files', 'conflict-help', 'conflict-example']) {
    document.getElementById(id).classList.toggle('hidden', files.length === 0);
  }
  document.getElementById('conflict-files').replaceChildren(...files.map(f => {
    const div = document.createElement('div');
    div.className = 'changed-file modified';
    div.textContent = f;
    return div;
  }));
  document.getElementById('conflict-dialog').classList.remove('hidden');

  if (!files.length || !(files.includes(currentFile) || await openFile(files[0]))) return;
  const marker = monacoEditor.getModel().findNextMatch('<<<<<<< ', { lineNumber: 1, column: 1 }, false, true, null, false);
  if (marker) {
    monacoEditor.setPosition(marker.range.getStartPosition());
    monacoEditor.revealLineInCenter(marker.range.startLineNumber);
  }
}

/** Write unsaved edits to disk now. Resolves false if they could not be saved. */
function flushSave () {
  clearTimeout(pendingSave);
  if (!_doc || !_dirty) return _saveQueue;
  const doc     = _doc;
  const content = editorText();
  _dirty = false;
  _saveQueue = _saveQueue.then(async () => {
    const res = await window.soil.writeFile(doc.path, content, { dir: doc.dir, encoding: doc.encoding })
      .catch(err => ({ ok: false, error: err.message }));
    if (!res.ok) {
      notify(`Could not save ${doc.path}: ${res.error}`);
      if (_doc === doc) _dirty = true;
      return false;
    }
    if (res.encoding !== doc.encoding) {
      appendLog(`${doc.path} now contains characters its old encoding cannot hold — saved as UTF-8`, 'warn');
      doc.encoding = res.encoding;
    }
    doc.diskContent = content;
    return true;
  });
  return _saveQueue;
}

/** Leave the editor empty and read-only (project without an editable file) */
function closeDocument () {
  _openSeq++;
  _doc = null;
  _dirty = false;
  currentFile = null;
  setEditorText('% No editable file is open');
  updateReadOnly();
}

/** Open a project file in the editor. Resolves true once it is showing. */
async function openFile (relPath) {
  if (!relPath || !projectDir || !monacoEditor) return false;
  const seq = ++_openSeq;
  const dir = projectDir;

  const res = NOT_TEXT.test(relPath)
    ? { ok: false, notText: true }
    : await window.soil.readFile(relPath);
  if (seq !== _openSeq) return false;
  if (!res.ok) {
    notify(res.notText
      ? `${relPath} is not a text file, so it can't be opened in the editor`
      : `Could not open ${relPath}: ${res.error}`, res.notText ? 'warn' : 'error');
    $fileSelect.value = currentFile || '';
    return false;
  }

  // Save the current file first, including anything typed while reading the new one
  do {
    if (!(await flushSave())) {
      notify(`Staying on ${currentFile}, because it has changes that could not be saved`);
      $fileSelect.value = currentFile || '';
      return false;
    }
    if (seq !== _openSeq) return false;
  } while (_dirty);

  _doc = { dir, path: relPath, encoding: res.encoding, diskContent: res.content };
  currentFile = relPath;
  monaco.editor.setModelLanguage(monacoEditor.getModel(), 'latex');
  setEditorText(res.content);
  updateReadOnly();
  monacoEditor.setScrollTop(0);
  if (res.encoding !== 'utf-8') appendLog(`${relPath} is not UTF-8 — keeping its Latin-1 encoding`);

  // Refresh gutter decorations for the new file
  refreshGutterDecorations();

  // Highlight in file tree
  for (let dir = relPath; dir.includes('/');) {   // show it, even if its folder was closed
    dir = dir.slice(0, dir.lastIndexOf('/'));
    if (_closedDirs.delete(dir)) populateFileTree(projectFiles);
  }
  document.querySelectorAll('#file-tree li').forEach(li => {
    li.classList.toggle('active', li.dataset.path === relPath);
  });

  // Update selector
  $fileSelect.value = relPath;
  return true;
}

function scheduleSave () {
  if (!_doc) return;
  _editVersion++;
  _dirty = true;
  clearTimeout(pendingSave);
  pendingSave = setTimeout(flushSave, SAVE_DEBOUNCE);
}

// ── Compile ──────────────────────────────────────────────────

async function doCompile () {
  if (_pushingNow || !projectDir) return;  // never compile while pushing
  const dir = projectDir;
  clearTimeout(compileTimer);
  if (!(await flushSave()) || _pushingNow) return;   // compile what is in the editor
  setStatus($compileInd, 'Compiling…', 'busy');

  _compileRunning++;
  let result;
  try {
    result = await window.soil.compile(currentFile);
  } catch (err) {
    result = { ok: false, error: err.message };
  } finally {
    _compileRunning--;
  }
  // A newer compile took over, or another project was opened
  if (result.cancelled || dir !== projectDir) return;

  if (result.ok) {
    const failed = result.errors.length > 0;
    setStatus($compileInd, failed ? 'Compiled with errors' : 'Compiled', failed ? 'error' : 'ok');
    loadPdf(result.pdfUrl);
  } else {
    setStatus($compileInd, 'Did not compile', 'error');
    appendLog('Compilation failed: ' + (result.error || ''), 'error');
  }

  // Apply error/warning decorations to the editor
  applyCompileDecorations(result.errors || [], result.warnings || []);

  // Populate compile errors panel
  populateCompileErrors(result.errors || [], result.warnings || [], result.ok, result.error);
}

// ── Auto-compile ─────────────────────────────────────────────

function scheduleAutoCompile () {
  clearTimeout(compileTimer);
  if (autoCompileMode === 'off' || _pushingNow) return;
  const delay = autoCompileMode === 'fast' ? 1500 : 5000;
  compileTimer = setTimeout(() => doCompile(), delay);
}

// ── Error / Warning decorations ──────────────────────────────

function applyCompileDecorations (errors, warnings) {
  if (!monacoEditor) return;
  const decorations = [];

  for (const err of errors) {
    if (!err.line) continue;
    if (err.file && err.file !== currentFile) continue;
    decorations.push({
      range: new monaco.Range(err.line, 1, err.line, 1),
      options: {
        isWholeLine: true,
        className: 'line-error',
        inlineClassName: 'line-error-text',
        glyphMarginClassName: 'glyph-error',
        overviewRuler: { color: cssColor('--error'), position: monaco.editor.OverviewRulerLane.Right },
        glyphMarginHoverMessage: { value: `**Error:** ${err.message}` },
        hoverMessage: { value: `**Error:** ${err.message}` }
      }
    });
  }

  for (const warn of warnings) {
    if (!warn.line) continue;
    if (warn.file && warn.file !== currentFile) continue;
    decorations.push({
      range: new monaco.Range(warn.line, 1, warn.line, 1),
      options: {
        isWholeLine: true,
        className: 'line-warning',
        inlineClassName: 'line-warning-text',
        glyphMarginClassName: 'glyph-warning',
        overviewRuler: { color: cssColor('--warn'), position: monaco.editor.OverviewRulerLane.Right },
        glyphMarginHoverMessage: { value: `**Warning:** ${warn.message}` },
        hoverMessage: { value: `**Warning:** ${warn.message}` }
      }
    });
  }

  errorDecorationIds = monacoEditor.deltaDecorations(errorDecorationIds, decorations);
}

// ── Compile errors panel ─────────────────────────────────────

let _hadErrors = false;

function populateCompileErrors (errors, warnings, ok, reason) {
  const failed = !ok || errors.length > 0;
  if (errors.length || warnings.length) {
    $compileErrors.replaceChildren(
      ...errors.map(err => createIssueRow('error', err)),
      ...warnings.map(warn => createIssueRow('warning', warn)));
  } else {
    $compileErrors.replaceChildren(element('p', 'list-empty',
      ok ? 'No problems.' : `Compilation failed: ${reason || 'the Log tab has the details'}`));
  }
  setCount('error-count', errors.length);
  setCount('warning-count', warnings.length);

  // Open the panel when something breaks, not on every compile while it stays broken
  if (failed && !_hadErrors) {
    switchLogTab('errors');
    setLogOpen(true);
  }
  _hadErrors = failed;
}

function setCount (id, n) {
  const el = document.getElementById(id);
  el.textContent = n || '';
  el.classList.toggle('hidden', !n);
}

function createIssueRow (type, issue) {
  const body = element('div', 'issue-body', element('div', 'issue-message', issue.message));
  if (issue.file || issue.line) {
    let where = issue.file || '';
    if (issue.line) where += (where ? ':' : 'line ') + issue.line;
    body.append(element('div', 'issue-location', where));
  }
  const row = element('div', `compile-issue ${type}`, icon(type), body);
  if (!issue.line) return row;

  // Click to jump to the line
  row.classList.add('jump');
  asButton(row, async () => {
    const elsewhere = issue.file && issue.file !== currentFile && projectFiles.includes(issue.file);
    if (elsewhere && !(await openFile(issue.file))) return;
    if (monacoEditor) {
      monacoEditor.revealLineInCenter(issue.line);
      monacoEditor.setPosition({ lineNumber: issue.line, column: 1 });
      monacoEditor.focus();
    }
  });
  return row;
}

/** Make a row work with the mouse and the keyboard */
function asButton (el, action) {
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.addEventListener('click', action);
  el.addEventListener('keydown', (e) => {
    if (e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); action(e); }
  });
}

// ── Log panel tabs ───────────────────────────────────────────

function switchLogTab (tabName) {
  for (const t of $logTabs) {
    t.classList.toggle('active', t.dataset.tab === tabName);
  }
  $compileErrors.classList.toggle('active', tabName === 'errors');
  $logContent.classList.toggle('active', tabName === 'console');
  if (tabName === 'console') {
    requestAnimationFrame(() => { $logContent.scrollTop = $logContent.scrollHeight; });
  } else {
    $compileErrors.scrollTop = 0;
  }
}

// ── Git gutter decorations ───────────────────────────────────

async function refreshGutterDecorations () {
  if (!monacoEditor || !currentFile) return;
  const file  = currentFile;
  const hunks = await window.soil.getFileDiff(file);
  if (file !== currentFile) return;
  const decorations = [];

  for (const hunk of hunks) {
    const css = hunk.type === 'added'  ? 'gutter-added'
              : hunk.type === 'modified' ? 'gutter-modified'
              : 'gutter-deleted';

    for (let line = hunk.startLine; line <= hunk.endLine; line++) {
      decorations.push({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          isWholeLine: true,
          linesDecorationsClassName: css
        }
      });
    }
  }

  gutterDecorationIds = monacoEditor.deltaDecorations(gutterDecorationIds, decorations);
}

// ── Create / Upload / Download ───────────────────────────────

async function doNewFile () {
  const name = await showNewFileDialog();
  if (!name) return;
  const relPath = name.trim();
  const res = await window.soil.createFile(relPath);
  if (res.ok) {
    populateFileTree(res.files);
    openFile(relPath);
    appendLog(`Created ${relPath}`);
  } else {
    notify('Could not create the file: ' + res.error);
  }
}

let _newFileResolve = null;

function showNewFileDialog () {
  return new Promise((resolve) => {
    _newFileResolve = resolve;
    const $dlg = document.getElementById('new-file-dialog');
    const $inp = document.getElementById('new-file-name');
    $inp.value = '';
    $dlg.classList.remove('hidden');
  });
}

async function doUploadFiles () {
  const res = await window.soil.uploadFiles();
  if (res.ok) {
    populateFileTree(res.files);
    appendLog('Files added');
  } else if (res.error !== 'Cancelled') {
    notify('Could not add the files: ' + res.error);
  }
}

async function doDownloadPdf () {
  const res = await window.soil.downloadPdf(currentFile);
  if (res.ok) {
    appendLog('PDF saved');
  } else if (res.error !== 'Cancelled') {
    notify('Could not save the PDF: ' + res.error);
  }
}

// ── Push + Commit (with confirmation dialog) ─────────────────

let _pushResolve = null;

function showPushDialog () {
  return new Promise(async (resolve) => {
    _pushResolve = resolve;
    const [files, unpushed] = await Promise.all([window.soil.getChangedFiles(), window.soil.hasUnpushed()]);
    const $list = document.getElementById('push-changed-files');
    $list.innerHTML = '';

    if (unpushed.count > 0) {
      const p = document.createElement('p');
      p.className = 'no-changes';
      p.textContent = `${unpushed.count} earlier commit${unpushed.count > 1 ? 's' : ''} waiting to be pushed`;
      $list.appendChild(p);
    }
    if (files.length === 0 && unpushed.count === 0) {
      $list.innerHTML = '<p class="no-changes">No changes to push</p>';
    } else {
      for (const f of files) {
        const div = document.createElement('div');
        div.className = `changed-file ${f.status}`;
        div.textContent = f.path;
        $list.appendChild(div);
      }
    }

    document.getElementById('push-dialog').classList.remove('hidden');
  });
}

async function doPushCommit () {
  if (_pushingNow || !projectDir) return;
  // If offline, offer to commit locally instead
  if (!_isOnline) {
    appendLog('Offline — committing changes locally…');
    const res = await withFilesLocked(() => window.soil.commitLocal());
    if (res.conflict) {
      showConflict(res);
    } else if (res.ok) {
      if (res.nothingToCommit) {
        appendLog('Nothing to commit');
      } else {
        setSync('Saved, waiting to push');
        appendLog(`Committed ${res.committed} file(s) locally — will push when back online`);
        updateOfflineUnpushedCount();
      }
    } else {
      notify('Could not save your changes for the next push: ' + (res.error || ''));
    }
    return;
  }

  await flushSave();   // so the dialog lists what was just typed
  const confirmed = await showPushDialog();
  if (!confirmed) return;

  setSync('Pushing…', 'busy');
  appendLog('Push + Commit…');

  const result = await withFilesLocked(() => window.soil.pushCommit());
  if (result.conflict) {
    showConflict(result);
  } else if (result.ok) {
    if (result.nothingToCommit) {
      setSync('Nothing to push', 'ok');
      appendLog('Nothing to push');
    } else if (result.offline) {
      setSync('Saved, waiting to push');
      appendLog('Committed locally (offline)');
    } else {
      setSync('Pushed', 'ok');
      appendLog('Push + Commit complete');
    }
    if (result.updated) scheduleAutoCompile();
  } else if (result.error === 'TOKEN_REQUIRED') {
    showTokenNeeded();
  } else {
    setSync('Sync failed', 'error');
    notify('Push failed: ' + (result.error || ''));
  }
}

/** The token dialog itself is opened by the main process */
function showTokenNeeded () {
  setSync('Token needed', 'error');
  appendLog('Overleaf did not accept the Git token — paste a new one, then try again', 'warn');
}

async function doPull () {
  if (_pushingNow || !projectDir) return;
  if (!_isOnline) {
    notify('You are offline. Pull again once you are connected.', 'warn');
    return;
  }
  setSync('Pulling…', 'busy');
  appendLog('Pulling from Overleaf…');

  const result = await withFilesLocked(() => window.soil.pull());
  if (result.conflict) {
    showConflict(result);
  } else if (result.error === 'TOKEN_REQUIRED') {
    showTokenNeeded();
  } else if (result.ok) {
    setSync('Up to date', 'ok');
    appendLog('Pull complete');
    scheduleAutoCompile();
  } else {
    setSync('Sync failed', 'error');
    notify('Pull failed: ' + (result.error || ''));
  }
}

// ── Sync (backward compat) ──────────────────────────────────

async function doSync () {
  return doPushCommit();
}

// ── Offline / Online handling ────────────────────────────────

async function updateOfflineUnpushedCount () {
  try {
    const info = await window.soil.hasUnpushed();
    if (info.unpushed && info.count > 0) {
      $offlineUnpushed.textContent = `Commits waiting to be pushed: ${info.count}`;
    } else {
      $offlineUnpushed.textContent = '';
    }
  } catch { $offlineUnpushed.textContent = ''; }
}

function setOfflineUI (offline) {
  _isOnline = !offline;
  if (offline) {
    $offlineBanner.classList.remove('hidden');
    setSync('Offline');
    $btnPush.title = 'Keep these changes ready for the next push';
    $btnPull.disabled = true;
    updateOfflineUnpushedCount();
  } else {
    $offlineBanner.classList.add('hidden');
    $btnPush.title = 'Send your changes to Overleaf';
    $btnPull.disabled = false;
    setSync('Online', 'ok');
  }
}

async function handleBackOnline () {
  setOfflineUI(false);
  appendLog('Network restored — you are back online');
  // Check for unpushed commits and show dialog
  try {
    const info = await window.soil.hasUnpushed();
    if (info.unpushed && info.count > 0) {
      showBackOnlineDialog(info.count);
    }
  } catch { /* ignore */ }
}

function showBackOnlineDialog (count) {
  $backOnlineCount.textContent = count;
  $backOnlineDialog.classList.remove('hidden');
  appendLog(`${count} unsynced commit(s) — sync dialog shown`);
}

function handleGoneOffline () {
  setOfflineUI(true);
  appendLog('Network lost — working offline. All changes saved locally.', 'warn');
}

async function pollSyncStatus () {
  try {
    const status = await window.soil.syncStatus();
    if (!status.active) return;
    if (status.syncing) {
      setSync('Syncing…', 'busy');
    } else if (status.error) {
      setSync('Sync failed', 'error');
    } else if ($syncIndicator.dataset.state !== 'idle' && $syncIndicator.dataset.state !== 'busy') {
      return;   // keep showing how the last push or pull went
    } else if (status.online === false) {
      setSync('Offline');
    } else {
      setSync('Online', 'ok');
    }
  } catch { /* ignore */ }
}

// ── File tree ────────────────────────────────────────────────

const _closedDirs = new Set();

function fileIcon (name) {
  if (/\.(png|jpe?g|gif|eps|svg)$/i.test(name)) return 'image';
  if (/\.bib$/i.test(name)) return 'book';
  if (/\.tex$/i.test(name)) return 'file-text';
  return 'file';
}

function populateFileTree (files) {
  projectFiles = files;

  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.split('/');
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] });
      node = node.dirs.get(dir);
    }
    node.files.push(file);
  }

  const rows = [];
  const add = (label, iconName, depth, action) => {
    const li = element('li', '', icon(iconName), element('span', '', label));
    li.style.setProperty('--depth', depth);
    asButton(li, action);
    li.setAttribute('role', 'treeitem');
    li.setAttribute('aria-level', depth + 1);
    rows.push(li);
    return li;
  };
  const walk = (node, depth, prefix) => {
    for (const [name, child] of node.dirs) {
      const dir  = prefix + name;
      const open = !_closedDirs.has(dir);
      const li = add(name, 'chevron-right', depth, () => {
        if (!_closedDirs.delete(dir)) _closedDirs.add(dir);
        populateFileTree(projectFiles);
        $fileTree.querySelector(`[data-dir="${CSS.escape(dir)}"]`)?.focus();
      });
      li.classList.add('dir');
      li.dataset.dir = dir;
      li.setAttribute('aria-expanded', open);
      if (open) walk(child, depth + 1, dir + '/');
    }
    for (const file of node.files) {
      const li = add(file.split('/').pop(), fileIcon(file), depth, () => openFile(file));
      li.dataset.path = file;
      li.title = NOT_TEXT.test(file) ? `${file} (images and PDFs can't be edited in Soil)` : file;
      li.classList.toggle('active', file === currentFile);
    }
  };
  walk(root, 0, '');
  $fileTree.replaceChildren(...rows);

  $fileSelect.replaceChildren(...files.filter(f => !NOT_TEXT.test(f)).map(f => new Option(f, f)));
  $fileSelect.value = currentFile || '';
}

async function refreshFileTree () {
  const files = await window.soil.listFiles();
  populateFileTree(files);
}

// ── Gutter (resize) ─────────────────────────────────────────

function initGutter () {
  const gutter = document.getElementById('gutter');
  const left   = document.getElementById('editor-column');
  let drag = null;

  gutter.addEventListener('mousedown', (e) => {
    const width = left.offsetWidth;
    drag = { x: e.clientX, width, both: width + $pdfPane.offsetWidth };
    gutter.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const width = Math.max(220, Math.min(drag.both - 260, drag.width + e.clientX - drag.x));
    // As proportions, so both panes follow when the window changes size
    left.style.flex     = `${width} 1 0`;
    $pdfPane.style.flex = `${drag.both - width} 1 0`;
  });

  window.addEventListener('mouseup', () => {
    if (!drag) return;
    drag = null;
    gutter.classList.remove('dragging');
    document.body.style.cursor = '';
  });

  gutter.addEventListener('dblclick', () => { left.style.flex = $pdfPane.style.flex = ''; });
}

// ── Log panel toggle ─────────────────────────────────────────

function setLogOpen (open) {
  $logPanel.classList.toggle('collapsed', !open);
  document.getElementById('log-toggle').setAttribute('aria-expanded', open);
}

function initLogToggle () {
  document.getElementById('log-toggle').addEventListener('click', () => setLogOpen($logPanel.classList.contains('collapsed')));

  for (const tab of $logTabs) {
    tab.addEventListener('click', () => {
      switchLogTab(tab.dataset.tab);
      setLogOpen(true);
    });
  }

  // Drag the top edge to resize
  const $handle = document.getElementById('log-resize-handle');
  let drag = null;
  $handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    drag = { y: e.clientY, height: $logPanel.offsetHeight };
    document.body.style.cursor = 'row-resize';
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const height = Math.max(80, Math.min(drag.height + drag.y - e.clientY, window.innerHeight * 0.6));
    $logPanel.style.setProperty('--log-height', height + 'px');
  });
  window.addEventListener('mouseup', () => {
    if (!drag) return;
    drag = null;
    document.body.style.cursor = '';
  });
  $handle.addEventListener('dblclick', () => $logPanel.style.removeProperty('--log-height'));
}

// ── Dialogs ──────────────────────────────────────────────────

/** Keyboard focus moves into an open dialog and back out; Escape cancels it */
function initDialogs () {
  const overlays = [...document.querySelectorAll('.modal-overlay')];
  const open = new Map();   // dialog → what had the focus before it
  const refresh = () => {
    for (const el of overlays) {
      const visible = !el.classList.contains('hidden');
      if (visible && !open.has(el)) {
        open.set(el, document.activeElement);
        (document.getElementById(el.dataset.focus) || el.querySelector('.modal-box')).focus();
      }
    }
    $welcome.inert = $editor.inert = overlays.some(el => !el.classList.contains('hidden'));
    for (const [el, before] of open) {
      if (!el.classList.contains('hidden')) continue;
      open.delete(el);
      if (document.activeElement === document.body) before?.focus();
    }
  };
  const observer = new MutationObserver(refresh);
  overlays.forEach(el => observer.observe(el, { attributeFilter: ['class'] }));

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.querySelector('select:open')) return;
    const top = overlays.filter(el => !el.classList.contains('hidden')).pop();
    if (top) document.getElementById(top.dataset.cancel).click();
  });
  for (const [field, button] of [['git-url', 'btn-clone-go'], ['git-token-input', 'btn-token-save'], ['settings-token-input', 'btn-settings-token-edit-save']]) {
    document.getElementById(field).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById(button).click();
    });
  }
}

// ── Event wiring ─────────────────────────────────────────────

function isOverleafLoggedIn () {
  return _loggedIn || allProjects.length > 0;
}

/** Show who is signed in to Overleaf (null: nobody) */
function setAccount (name) {
  _loggedIn = name !== null;
  $loginLabel.textContent = name ?? 'Sign in to Overleaf';
  $btnOverleafLogin.title = name === null ? '' : 'Show your Overleaf projects';
  $userEmail.textContent  = name ?? '';
  $userIndicator.classList.toggle('hidden', name === null);
  if (name === null) allProjects = [];
  updateHome();
}

/** Home lists recent and Overleaf projects, or offers a way to start if there are none */
function updateHome () {
  $projectBrowser.classList.toggle('hidden', !isOverleafLoggedIn());
  $homeSheet.classList.toggle('empty', !isOverleafLoggedIn() && $recentProjects.classList.contains('hidden'));
}

function closeHomeDialogs () {
  $loginDialog.classList.add('hidden');
  $cloneDialog.classList.add('hidden');
  $loginStatus.textContent = '';
  $cloneStatus.textContent = '';
}

function showOverleafProjects () {
  closeHomeDialogs();
  updateHome();
  loadOverleafProjects();
}

/** Overleaf projects when signed in, otherwise the sign-in dialog */
function goToOverleaf () {
  closeHomeDialogs();
  if (isOverleafLoggedIn()) showOverleafProjects();
  else $loginDialog.classList.remove('hidden');
}

async function signOut () {
  await window.soil.overleafLogout();
  setAccount(null);
  appendLog('Signed out of Overleaf');
}

// ── Recent projects ──────────────────────────────────────────

async function loadRecentProjects () {
  renderRecentList(await window.soil.getRecentProjects() || []);
}

function renderRecentList (recents) {
  $recentList.replaceChildren(...recents.map((r) => {
    const remove = element('button', 'icon-btn reveal', icon('x'));
    remove.title = 'Remove from this list';
    remove.setAttribute('aria-label', `Remove ${r.name} from this list`);
    remove.addEventListener('click', async (e) => {
      e.stopPropagation();
      const result = await window.soil.removeRecentProject(r.dir);
      if (result.ok) renderRecentList(result.recents || []);
    });
    const row = element('div', 'list-row',
      element('div', 'list-row-main', element('div', 'list-row-title', r.name), element('div', 'list-row-meta', r.dir)), remove);
    row.title = r.dir;
    asButton(row, () => openRecentProject(r.dir));
    return row;
  }));
  $recentProjects.classList.toggle('hidden', recents.length === 0);
  updateHome();
}

async function openRecentProject (dir) {
  const result = await window.soil.openProjectDir(dir);
  if (!result.ok) {
    notify(`Could not open the project: ${result.error}`, 'warn');
    // Refresh recents (stale entry removed on the backend)
    loadRecentProjects();
  }
}

// ── Ollama / AI helpers ──────────────────────────────────────

/** Check if Ollama is reachable and populate models */
async function ollamaDetect () {
  const check = await window.soil.ollamaCheck();
  _ollamaRunning = check.running;
  if (_ollamaRunning) {
    await ollamaLoadModels();
  }
  return _ollamaRunning;
}

/** Refresh the model list from Ollama */
async function ollamaLoadModels () {
  const result = await window.soil.ollamaListModels();
  if (result.ok) {
    _ollamaModels = result.models;
    populateModelSelects();
  }
}

/** Populate both the panel and settings model dropdowns */
function populateModelSelects () {
  const selects = [$aiModelSelect, $settingsAiModel];
  for (const sel of selects) {
    const prev = sel.value;
    sel.innerHTML = '';
    if (_ollamaModels.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = _ollamaRunning ? 'No models installed' : 'Not connected';
      sel.appendChild(opt);
    } else {
      for (const m of _ollamaModels) {
        const opt = document.createElement('option');
        opt.value = m.name;
        opt.textContent = m.name;
        sel.appendChild(opt);
      }
      // Restore preferred model if available
      if (_ollamaPrefs.preferredModel && _ollamaModels.some(m => m.name === _ollamaPrefs.preferredModel)) {
        sel.value = _ollamaPrefs.preferredModel;
      } else if (prev && _ollamaModels.some(m => m.name === prev)) {
        sel.value = prev;
      }
    }
  }
  // Sync initial value
  if ($aiModelSelect.value && $aiModelSelect.value !== $settingsAiModel.value) {
    $settingsAiModel.value = $aiModelSelect.value;
  }
}

/** Handle the AI button click — detect, prompt, or open panel */
async function handleAIClick () {
  if (_aiStreaming) return; // ignore while streaming

  if (!_ollamaRunning) {
    const running = await ollamaDetect();
    if (running) {
      openAIPanel();
      return;
    }

    // Check prefs
    _ollamaPrefs = await window.soil.ollamaGetPrefs();

    if (_ollamaPrefs.neverAsk) {
      // User said never ask — show install dialog (they might have uninstalled)
      $ollamaInstallDialog.classList.remove('hidden');
      return;
    }

    if (_ollamaPrefs.autoStart === 'always') {
      // Try to start automatically (silently)
      const startResult = await window.soil.ollamaStart();
      if (startResult.ok) {
        _ollamaRunning = true;
        await ollamaLoadModels();
        openAIPanel();
        appendLog('Ollama started automatically');
        return;
      }
      // Start failed — Ollama may have been uninstalled
      $ollamaInstallDialog.classList.remove('hidden');
      return;
    }

    // autoStart is 'ask' — show the prompt, don't start yet
    $ollamaPromptDialog.classList.remove('hidden');
    return;
  }

  // Already running — toggle panel
  toggleAIPanel();
}

function openAIPanel () {
  $aiPanel.classList.remove('hidden');
  $btnAI.classList.add('on');
  $aiInput.focus();
}

function closeAIPanel () {
  $aiPanel.classList.add('hidden');
  $btnAI.classList.remove('on');
}

function toggleAIPanel () {
  if ($aiPanel.classList.contains('hidden')) {
    openAIPanel();
  } else {
    closeAIPanel();
  }
}

/** Build the system prompt — unified assistant */
function buildSystemPrompt () {
  return 'You are an expert LaTeX assistant embedded in the Soil editor. Be concise and precise. When providing LaTeX code, wrap it in fenced code blocks using ```latex ... ```. Use plain text for explanations. You can help fix compilation errors, generate LaTeX code, explain concepts, and assist with formatting, equations, tables, bibliographies, and document structure. When the user shares code or errors from their document, focus on identifying the issue and providing corrected code.';
}

/** Get context (current file content + last compile errors) for "fix" mode */
function getEditorContext () {
  const context = {};
  if (monacoEditor) {
    context.source = monacoEditor.getValue();
    context.fileName = currentFile || 'unknown.tex';
  }
  // Grab last error log lines
  const logLines = $logContent.querySelectorAll('.log-line.error, .log-line.warn');
  if (logLines.length > 0) {
    const recentErrors = [];
    const startIdx = Math.max(0, logLines.length - 10);
    for (let i = startIdx; i < logLines.length; i++) {
      recentErrors.push(logLines[i].textContent);
    }
    context.recentErrors = recentErrors.join('\n');
  }
  return context;
}

/** Render markdown-like text into an element (code blocks, inline code, bold, italic) */
function renderAIMarkdown (el, text) {
  // Split text into segments: fenced code blocks vs. everything else
  const parts = text.split(/(```[\s\S]*?```|```[\s\S]*$)/g);
  el.innerHTML = '';

  for (const part of parts) {
    if (!part) continue;

    // Fenced code block (complete or in-progress)
    const codeMatch = part.match(/^```(\w*)\n?([\s\S]*?)(?:```)?$/);
    if (part.startsWith('```')) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      const lang = codeMatch ? codeMatch[1] : '';
      let content = codeMatch ? codeMatch[2] : part.slice(3);
      // Remove trailing ``` if present
      if (content.endsWith('```')) content = content.slice(0, -3);
      // Remove trailing newline
      if (content.endsWith('\n')) content = content.slice(0, -1);
      if (lang) pre.dataset.lang = lang;
      code.textContent = content;
      pre.appendChild(code);
      el.appendChild(pre);
      continue;
    }

    // Regular text — handle inline code, bold, italic
    const span = document.createElement('span');
    // Process inline formatting
    let html = escapeHtml(part);
    // Inline code: `...`
    html = html.replace(/`([^`]+)`/g, '<code class="ai-inline-code">$1</code>');
    // Bold: **...**
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    // Italic: *...*
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
    // Line breaks
    html = html.replace(/\n/g, '<br>');
    span.innerHTML = html;
    el.appendChild(span);
  }
}

/** Escape HTML special characters */
function escapeHtml (str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Send a message in the AI panel */
async function sendAIMessage () {
  const text = $aiInput.value.trim();
  if (!text || _aiStreaming) return;
  if (!_ollamaRunning) { handleAIClick(); return; }

  const model = $aiModelSelect.value;
  if (!model) {
    addAIMessage('error', 'No model selected. Install one first, for example with: ollama pull llama3.2');
    return;
  }

  // Build user message — always include editor context if available
  let userContent = text;
  const ctx = getEditorContext();
  if (ctx.recentErrors) {
    userContent += `\n\nRECENT COMPILE LOG:\n${ctx.recentErrors}`;
  }
  if (ctx.source) {
    const src = ctx.source.length > 8000 ? ctx.source.slice(0, 8000) + '\n... (truncated)' : ctx.source;
    userContent += `\n\nCURRENT SOURCE (${ctx.fileName}):\n${src}`;
  }

  // Show user message in panel
  addAIMessage('user', text);
  $aiInput.value = '';

  // Build messages array — always keep conversation history
  const systemMsg = { role: 'system', content: buildSystemPrompt() };
  _aiConversation.push({ role: 'user', content: userContent });
  // Keep last 20 messages to avoid context overflow
  if (_aiConversation.length > 20) {
    _aiConversation = _aiConversation.slice(-20);
  }

  const messages = [systemMsg, ..._aiConversation];

  // Show thinking indicator and switch to cancel button
  const thinkingEl = addAIMessage('thinking', 'Thinking');
  _aiStreaming = true;
  $aiSend.classList.add('hidden');
  $aiCancel.classList.remove('hidden');

  // Stream the response
  let fullResponse = '';
  const responseEl = document.createElement('div');
  responseEl.className = 'ai-msg assistant';

  const tokenHandler = (token) => {
    if (thinkingEl.parentNode) thinkingEl.remove();
    fullResponse += token;
    renderAIMarkdown(responseEl, fullResponse);
    if (!responseEl.parentNode) {
      $aiMessages.appendChild(responseEl);
    }
    $aiMessages.scrollTop = $aiMessages.scrollHeight;
  };

  // Listen for this answer only: a listener left behind would also receive the next one
  const unsubscribe = window.soil.onOllamaToken(tokenHandler);
  let result;
  try {
    result = await window.soil.ollamaChatStream({ model, messages });
  } catch (err) {
    result = { ok: false, error: err.message };
  } finally {
    unsubscribe();
  }

  if (thinkingEl.parentNode) thinkingEl.remove();
  if (fullResponse) _aiConversation.push({ role: 'assistant', content: fullResponse });
  if (!result.ok) addAIMessage('error', `Error: ${result.error}`);
  _aiStreaming = false;
  $aiSend.classList.remove('hidden');
  $aiCancel.classList.add('hidden');
}

/** Cancel the current AI generation */
async function cancelAIGeneration () {
  if (!_aiStreaming) return;
  await window.soil.ollamaCancelStream();
}

/** Add a message bubble to the AI panel */
function addAIMessage (type, text) {
  // Remove welcome message if present
  const welcome = $aiMessages.querySelector('.ai-welcome-msg');
  if (welcome) welcome.remove();

  const el = document.createElement('div');
  el.className = `ai-msg ${type}`;
  el.textContent = text;
  $aiMessages.appendChild(el);
  $aiMessages.scrollTop = $aiMessages.scrollHeight;
  return el;
}

/** Wire all AI-related events */
function wireAIEvents () {
  // AI button
  $btnAI.addEventListener('click', handleAIClick);

  // Panel close
  $aiPanelClose.addEventListener('click', closeAIPanel);

  // Send button
  $aiSend.addEventListener('click', sendAIMessage);

  // Cancel button — stop generation
  $aiCancel.addEventListener('click', cancelAIGeneration);

  // Enter to send (Shift+Enter for newline), Escape to cancel
  $aiInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendAIMessage();
    }
    if (e.key === 'Escape' && _aiStreaming) {
      e.preventDefault();
      cancelAIGeneration();
    }
  });

  // Model select in panel — sync to prefs
  $aiModelSelect.addEventListener('change', () => {
    const model = $aiModelSelect.value;
    $settingsAiModel.value = model;
    window.soil.ollamaSetPrefs({ preferredModel: model });
    _ollamaPrefs.preferredModel = model;
  });

  // Ollama prompt dialog buttons
  $btnOllamaYesOnce.addEventListener('click', async () => {
    $ollamaPromptDialog.classList.add('hidden');
    if ($ollamaNeverAsk.checked) {
      await window.soil.ollamaSetPrefs({ neverAsk: false, autoStart: 'ask' });
    }
    appendLog('Starting Ollama…');
    const startResult = await window.soil.ollamaStart();
    if (startResult.ok) {
      _ollamaRunning = true;
      await ollamaLoadModels();
      openAIPanel();
      appendLog('Ollama connected');
    } else {
      $ollamaInstallDialog.classList.remove('hidden');
    }
  });

  $btnOllamaYesAlways.addEventListener('click', async () => {
    $ollamaPromptDialog.classList.add('hidden');
    await window.soil.ollamaSetPrefs({ autoStart: 'always', neverAsk: false });
    _ollamaPrefs.autoStart = 'always';
    appendLog('Starting Ollama…');
    const startResult = await window.soil.ollamaStart();
    if (startResult.ok) {
      _ollamaRunning = true;
      await ollamaLoadModels();
      openAIPanel();
      appendLog('Ollama connected — will auto-start on future launches');
    } else {
      $ollamaInstallDialog.classList.remove('hidden');
    }
  });

  $btnOllamaNo.addEventListener('click', async () => {
    $ollamaPromptDialog.classList.add('hidden');
    if ($ollamaNeverAsk.checked) {
      await window.soil.ollamaSetPrefs({ neverAsk: true });
      _ollamaPrefs.neverAsk = true;
    }
  });

  // Install dialog
  $btnOllamaGet.addEventListener('click', () => {
    // Open Ollama website in the system browser via a simple anchor trick
    const a = document.createElement('a');
    a.href = 'https://ollama.com/download';
    a.target = '_blank';
    a.rel = 'noopener';
    a.click();
    $ollamaInstallDialog.classList.add('hidden');
  });
  $btnOllamaInstallClose.addEventListener('click', () => {
    $ollamaInstallDialog.classList.add('hidden');
  });
}

// ── Settings dialog helpers ──────────────────────────────────

function showSavedToken ({ hasToken, masked }) {
  $settingsTokenDisplay.textContent = hasToken ? masked : 'No token saved';
  $settingsTokenDisplay.classList.toggle('mono', hasToken);
  $btnSettingsTokenDelete.classList.toggle('hidden', !hasToken);
  $btnSettingsTokenChange.textContent = hasToken ? 'Change' : 'Add';
}

async function openSettingsDialog () {
  showSavedToken(await window.soil.getGitToken());
  $settingsTokenEdit.classList.add('hidden');
  $settingsTokenRow.classList.remove('hidden');
  $settingsTokenInput.value = '';
  $settingsTokenStatus.textContent = '';

  // Load Ollama prefs & status into settings
  _ollamaPrefs = await window.soil.ollamaGetPrefs();
  $settingsAiStartup.value = _ollamaPrefs.autoStart || 'ask';
  if (_ollamaRunning) {
    setStatus($settingsOllamaStatus, 'Connected', 'ok');
    await ollamaLoadModels();
  } else {
    setStatus($settingsOllamaStatus, 'Not running');
    populateModelSelects();
  }

  $settingsDialog.classList.remove('hidden');
}

function closeSettingsDialog () {
  $settingsDialog.classList.add('hidden');
}

function wireEvents () {
  // ── Welcome screen buttons ──
  $btnOverleafLogin.addEventListener('click', goToOverleaf);
  document.getElementById('btn-empty-login').addEventListener('click', goToOverleaf);
  document.getElementById('btn-empty-open').addEventListener('click', () => window.soil.openProject());

  $btnClone.addEventListener('click', () => {
    closeHomeDialogs();
    $cloneDialog.classList.remove('hidden');
  });

  document.querySelectorAll('.js-menu').forEach(btn => btn.addEventListener('click', () => {
    const { left, bottom } = btn.getBoundingClientRect();
    window.soil.showMenu(left, bottom);
  }));

  $btnOpen.addEventListener('click', () => window.soil.openProject());

  // ── Back to projects ──
  $btnBackProjects.addEventListener('click', () => {
    showScreen('welcome');
    loadRecentProjects();
    if (isOverleafLoggedIn()) showOverleafProjects();
  });

  // ── Login dialog ──
  $btnLoginCancel.addEventListener('click', closeHomeDialogs);

  $btnLoginGo.addEventListener('click', doOverleafLogin);

  // ── Project browser ──
  $btnRefreshProjects.addEventListener('click', loadOverleafProjects);
  $btnLogout.addEventListener('click', signOut);
  $btnEditorLogout.addEventListener('click', signOut);
  $projectSearch.addEventListener('input', () => renderProjectList(allProjects));

  // ── Clone dialog ──
  $btnCloneCancel.addEventListener('click', () => {
    $cloneDialog.classList.add('hidden');
    $cloneStatus.textContent = '';
  });

  $btnCloneGo.addEventListener('click', async () => {
    const url = $gitUrl.value.trim();
    if (!url) { $cloneStatus.textContent = 'Please enter a Git URL'; $cloneStatus.className = 'status-msg error'; return; }
    $cloneStatus.textContent = 'Cloning…';
    $cloneStatus.className = 'status-msg';
    $btnCloneGo.disabled = true;

    const result = await window.soil.cloneProject(url);
    $btnCloneGo.disabled = false;
    if (result.ok) {
      $cloneStatus.textContent = 'Done!';
      $cloneStatus.className = 'status-msg success';
    } else if (result.error === 'TOKEN_REQUIRED') {
      $cloneStatus.textContent = 'Git token needed — paste it in the dialog';
      $cloneStatus.className = 'status-msg';
    } else {
      $cloneStatus.textContent = result.error || 'Clone failed';
      $cloneStatus.className = 'status-msg error';
    }
  });

  // ── Toolbar ──
  $btnCompile.addEventListener('click', doCompile);
  $btnPush.addEventListener('click', doPushCommit);
  $btnPull.addEventListener('click', doPull);
  $autoCompile.addEventListener('change', (e) => { autoCompileMode = e.target.value; });
  $fileSelect.addEventListener('change', (e) => openFile(e.target.value));

  // ── Sidebar: New file / Upload ──
  $btnNewFile.addEventListener('click', doNewFile);
  $btnUploadFile.addEventListener('click', doUploadFiles);

  // ── PDF: Download ──
  $btnDownloadPdf.addEventListener('click', doDownloadPdf);

  // ── Settings dialog ──
  $btnSettings.addEventListener('click', openSettingsDialog);
  document.getElementById('btn-settings-editor').addEventListener('click', openSettingsDialog);
  $btnSettingsClose.addEventListener('click', closeSettingsDialog);
  // Close settings when clicking overlay backdrop
  $settingsDialog.addEventListener('click', (e) => {
    if (e.target === $settingsDialog) closeSettingsDialog();
  });

  // Token: Change
  $btnSettingsTokenChange.addEventListener('click', () => {
    $settingsTokenRow.classList.add('hidden');
    $settingsTokenEdit.classList.remove('hidden');
    $settingsTokenInput.focus();
  });
  $btnSettingsTokenEditCancel.addEventListener('click', () => {
    $settingsTokenEdit.classList.add('hidden');
    $settingsTokenRow.classList.remove('hidden');
    $settingsTokenInput.value = '';
    $settingsTokenStatus.textContent = '';
  });
  $btnSettingsTokenEditSave.addEventListener('click', async () => {
    const token = $settingsTokenInput.value.trim();
    if (!token) {
      $settingsTokenStatus.textContent = 'Please paste a token';
      $settingsTokenStatus.className = 'status-msg error';
      return;
    }
    const result = await window.soil.setGitToken(token);
    if (result.ok) {
      $settingsTokenStatus.textContent = 'Token saved';
      $settingsTokenStatus.className = 'status-msg success';
      $settingsTokenInput.value = '';
      // Refresh display
      showSavedToken(await window.soil.getGitToken());
      $settingsTokenEdit.classList.add('hidden');
      $settingsTokenRow.classList.remove('hidden');
      setTimeout(() => { $settingsTokenStatus.textContent = ''; }, 2000);
    } else {
      $settingsTokenStatus.textContent = result.error || 'Failed';
      $settingsTokenStatus.className = 'status-msg error';
    }
  });

  // Token: Delete
  $btnSettingsTokenDelete.addEventListener('click', async () => {
    await window.soil.clearGitToken();
    showSavedToken({ hasToken: false });
    $settingsTokenStatus.textContent = 'Token deleted';
    $settingsTokenStatus.className = 'status-msg';
    setTimeout(() => { $settingsTokenStatus.textContent = ''; }, 2000);
  });

  // Reset All Data — double confirmation
  $btnResetAll.addEventListener('click', () => {
    $resetConfirmDialog.classList.remove('hidden');
  });
  $btnResetCancel.addEventListener('click', () => {
    $resetConfirmDialog.classList.add('hidden');
  });
  $resetConfirmDialog.addEventListener('click', (e) => {
    if (e.target === $resetConfirmDialog) $resetConfirmDialog.classList.add('hidden');
  });
  $btnResetConfirm.addEventListener('click', async () => {
    $btnResetConfirm.disabled = true;
    $btnResetConfirm.textContent = 'Resetting…';
    await window.soil.resetAllData();
    // App will reload via main.js, but hide dialog in case something is slow
    $resetConfirmDialog.classList.add('hidden');
    $settingsDialog.classList.add('hidden');
  });

  // ── Git token dialog ──
  $btnTokenCancel.addEventListener('click', () => {
    $gitTokenDialog.classList.add('hidden');
    $gitTokenInput.value = '';
    $gitTokenStatus.textContent = '';
    // The token can also be added later
    if (_loggedIn && $welcome.classList.contains('active')) showOverleafProjects();
  });

  $btnTokenSettings.addEventListener('click', () => {
    window.soil.openOverleafSettings();
  });

  $btnTokenSave.addEventListener('click', async () => {
    const token = $gitTokenInput.value.trim();
    if (!token) {
      $gitTokenStatus.textContent = 'Please paste your token';
      $gitTokenStatus.className = 'status-msg error';
      return;
    }
    $btnTokenSave.disabled = true;
    $gitTokenStatus.textContent = 'Saving…';
    $gitTokenStatus.className = 'status-msg';
    const result = await window.soil.setGitToken(token);
    $btnTokenSave.disabled = false;
    if (result.ok) {
      $gitTokenStatus.textContent = $editor.classList.contains('active') ? 'Token saved. You can sync again now.' : 'Token saved.';
      $gitTokenStatus.className = 'status-msg success';
      $gitTokenInput.value = '';
      setTimeout(() => {
        $gitTokenDialog.classList.add('hidden');
        if (_loggedIn && $welcome.classList.contains('active')) showOverleafProjects();
      }, 800);
    } else {
      $gitTokenStatus.textContent = result.error || 'Failed to save token';
      $gitTokenStatus.className = 'status-msg error';
    }
  });

  // Listen for token request from main process
  window.soil.onRequestGitToken(() => {
    $gitTokenInput.value = '';
    $gitTokenStatus.textContent = '';
    $gitTokenDialog.classList.remove('hidden');
  });

  // ── Back-online sync dialog ──
  $btnOnlineSync.addEventListener('click', () => {
    $backOnlineDialog.classList.add('hidden');
    doPushCommit();
  });
  $btnOnlineLater.addEventListener('click', () => {
    $backOnlineDialog.classList.add('hidden');
    appendLog('Sync postponed — push when you\'re ready');
  });

  // ── Push dialog ──
  document.getElementById('btn-push-confirm').addEventListener('click', () => {
    document.getElementById('push-dialog').classList.add('hidden');
    if (_pushResolve) _pushResolve(true);
    _pushResolve = null;
  });
  document.getElementById('btn-push-cancel').addEventListener('click', () => {
    document.getElementById('push-dialog').classList.add('hidden');
    if (_pushResolve) _pushResolve(false);
    _pushResolve = null;
  });

  // ── Conflict dialog ──
  document.getElementById('btn-conflict-close').addEventListener('click', () => {
    document.getElementById('conflict-dialog').classList.add('hidden');
    setTimeout(() => monacoEditor.focus());   // once the page behind it is usable again
  });

  // ── New-file dialog ──
  const $newFileDlg = document.getElementById('new-file-dialog');
  const $newFileInp = document.getElementById('new-file-name');
  const confirmNewFile = () => {
    $newFileDlg.classList.add('hidden');
    const val = $newFileInp.value.trim();
    if (_newFileResolve) _newFileResolve(val || null);
    _newFileResolve = null;
  };
  const cancelNewFile = () => {
    $newFileDlg.classList.add('hidden');
    if (_newFileResolve) _newFileResolve(null);
    _newFileResolve = null;
  };
  document.getElementById('btn-newfile-create').addEventListener('click', confirmNewFile);
  document.getElementById('btn-newfile-cancel').addEventListener('click', cancelNewFile);
  $newFileInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmNewFile();
    if (e.key === 'Escape') cancelNewFile();
  });

  // ── PDF controls ──
  document.getElementById('pdf-prev').addEventListener('click', () => turnPdfPage(-1));
  document.getElementById('pdf-next').addEventListener('click', () => turnPdfPage(1));
  document.getElementById('pdf-zoom-in').addEventListener('click', () => zoomPdf(0.1));
  document.getElementById('pdf-zoom-out').addEventListener('click', () => zoomPdf(-0.1));
  $pdfZoomLevel.addEventListener('click', () => { pdfZoom = null; renderPdfPage(); });

  // ── IPC from main process ──
  window.soil.onProjectOpened(async (data) => {
    showScreen('editor');
    if (data.dir !== projectDir) clearPdf();
    if (data.dir !== projectDir) {
      _closedDirs.clear();
      setStatus($compileInd, '');
      _hadErrors = false;
    }
    projectDir = data.dir;
    $projectName.textContent = $projectName.title = data.dir.split(/[\\/]/).filter(Boolean).pop();
    document.getElementById('toolbar').classList.toggle('local', !data.gitEnabled);
    populateFileTree(data.files);
    _gitEnabled = data.gitEnabled;
    appendLog('Project loaded: ' + data.dir);
    if (data.gitEnabled) {
      // Check initial network state
      try {
        const net = await window.soil.checkNetwork();
        _isOnline = net.online;
        if (!net.online) {
          setOfflineUI(true);
        } else {
          setSync('Online', 'ok');
          // Check for unpushed commits from a previous offline session
          const info = await window.soil.hasUnpushed();
          if (info.unpushed && info.count > 0) {
            showBackOnlineDialog(info.count);
            appendLog(`${info.count} unpushed commit(s) from a previous session`);
          }
        }
      } catch {
        setSync('Online', 'ok');
      }
    } else {
      setSync('Local folder');
    }
    // Auto-open main.tex, else the first .tex, else any other text file
    const first = data.files.includes('main.tex') ? 'main.tex'
                : data.files.find(f => /\.tex$/i.test(f)) || data.files.find(f => !NOT_TEXT.test(f));
    if (first) await openFile(first);
    else if (await flushSave()) closeDocument();

    // Auto-compile on project open
    doCompile();

    // Initial gutter decorations
    setTimeout(() => refreshGutterDecorations(), 800);
  });

  window.soil.onLog((data) => appendLog(data.msg, data.level));

  // Main process wants everything on disk before closing or reloading
  window.soil.onFlushRequest(async () => window.soil.flushDone(await flushSave()));

  // Files changed on disk, by Soil or another program
  window.soil.onFileChanged(() => {
    if (!_pushingNow) reloadDocument();
    setTimeout(() => refreshGutterDecorations(), 300);
  });

  // Network status changes from sync engine
  window.soil.onNetworkChange((data) => {
    if (!_gitEnabled) return;
    if (data.online) {
      handleBackOnline();
    } else {
      handleGoneOffline();
    }
  });
  window.soil.onMenuClone(() => {
    showScreen('welcome');
    $btnClone.click();
  });
  window.soil.onMenuCompile(() => doCompile());
  window.soil.onMenuSync(() => doPushCommit());
  window.soil.onMenuPull(() => doPull());
  window.soil.onMenuOverleafLogin(() => {
    showScreen('welcome');
    goToOverleaf();
  });

  // ── Settings AI listeners ──
  $settingsAiModel.addEventListener('change', () => {
    const model = $settingsAiModel.value;
    $aiModelSelect.value = model;
    window.soil.ollamaSetPrefs({ preferredModel: model });
    _ollamaPrefs.preferredModel = model;
  });
  $settingsAiStartup.addEventListener('change', () => {
    const val = $settingsAiStartup.value;
    window.soil.ollamaSetPrefs({ autoStart: val, neverAsk: val === 'never' });
    _ollamaPrefs.autoStart = val;
    _ollamaPrefs.neverAsk = val === 'never';
  });

  // ── AI events ──
  wireAIEvents();
}

// ── Overleaf login flow ──────────────────────────────────────

async function doOverleafLogin () {
  $loginStatus.textContent = 'Opening Overleaf login…';
  $loginStatus.className = 'status-msg';
  $btnLoginGo.disabled = true;

  const result = await window.soil.overleafLogin();
  $btnLoginGo.disabled = false;

  if (result.ok) {
    $loginStatus.textContent = '';
    $loginDialog.classList.add('hidden');
    const label = result.displayName || result.email || 'Overleaf';
    setAccount(label);
    appendLog(`Signed in to Overleaf as ${label}`);

    // Syncing needs a Git token, so ask for it right away
    const tokenInfo = await window.soil.getGitToken();
    if (!tokenInfo.hasToken) {
      $gitTokenInput.value = '';
      $gitTokenStatus.textContent = '';
      $gitTokenDialog.classList.remove('hidden');
    } else {
      showOverleafProjects();
    }
  } else {
    $loginStatus.textContent = result.error || 'Login failed';
    $loginStatus.className = 'status-msg error';
  }
}

// ── Overleaf project browser ─────────────────────────────────

async function loadOverleafProjects () {
  if (!allProjects.length) $projectList.replaceChildren(element('p', 'list-empty', 'Loading projects…'));
  $projectStatus.textContent = '';

  // Fetch local project map in parallel with Overleaf projects
  const [result, localMap] = await Promise.all([
    window.soil.overleafProjects(),
    window.soil.getLocalProjectMap()
  ]);
  _localProjectMap = localMap || {};

  if (!result.ok) {
    $projectList.replaceChildren();
    $projectStatus.textContent = 'Could not load your projects: ' + (result.error || 'unknown error');
    $projectStatus.className = 'status-msg error';
    return;
  }

  allProjects = (result.projects || []).filter(p => !p.archived);
  // Sort by last updated (newest first)
  allProjects.sort((a, b) => {
    const da = a.lastUpdated ? new Date(a.lastUpdated) : 0;
    const db = b.lastUpdated ? new Date(b.lastUpdated) : 0;
    return db - da;
  });

  renderProjectList(allProjects);
  appendLog(`Loaded ${allProjects.length} project(s) from Overleaf`);
}

function renderProjectList (projects) {
  const query = ($projectSearch.value || '').toLowerCase().trim();
  const filtered = query
    ? projects.filter(p => p.name.toLowerCase().includes(query))
    : projects;

  if (filtered.length === 0) {
    $projectList.replaceChildren(element('p', 'list-empty', query ? 'No project has that name.' : 'No projects on this account yet.'));
    return;
  }

  $projectList.replaceChildren(...filtered.map((p) => {
    const localDir = _localProjectMap[p.id];
    const meta = [];
    if (p.lastUpdated) meta.push(new Date(p.lastUpdated).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }));
    if (p.ownerName) meta.push(p.ownerName);
    if (localDir) meta.push('On this computer');

    const button = (label, action) => {
      const btn = element('button', 'btn', label);
      btn.addEventListener('click', action);
      return btn;
    };
    const row = element('div', 'list-row',
      element('div', 'list-row-main', element('div', 'list-row-title', p.name), element('div', 'list-row-meta', meta.join(' · '))));
    if (localDir) {
      const again = button('Clone again', () => cloneFromBrowser(p));
      again.classList.add('quiet', 'reveal');
      row.append(again, button('Open', () => window.soil.openProjectDir(localDir)));
    } else {
      row.append(button('Clone', () => cloneFromBrowser(p)));
    }
    return row;
  }));
}

async function cloneFromBrowser (project) {
  $projectStatus.textContent = `Cloning "${project.name}"…`;
  $projectStatus.className = 'status-msg';
  appendLog(`Cloning project: ${project.name} (${project.id})`);

  const result = await window.soil.cloneOverleafProject(project.id, project.name);
  if (result.ok) {
    $projectStatus.textContent = 'Done!';
    $projectStatus.className = 'status-msg success';
  } else if (result.error === 'TOKEN_REQUIRED') {
    $projectStatus.textContent = 'Git token needed — paste it in the dialog';
    $projectStatus.className = 'status-msg';
  } else {
    $projectStatus.textContent = result.error || 'Clone failed';
    $projectStatus.className = 'status-msg error';
  }
}

// ── Setup events (first-launch tool download) ───────────────

function wireSetup () {
  window.soil.onSetupStart(() => {
    $setupOverlay.classList.remove('hidden');
    $btnRetrySetup.classList.add('hidden');
    $btnSkipSetup.classList.add('hidden');
    $setupMessage.classList.remove('error');
  });

  window.soil.onSetupProgress((data) => {
    $setupMessage.textContent = data.message;
    if (data.percent >= 0) {
      $setupBar.style.width = `${data.percent}%`;
    }
  });

  window.soil.onSetupComplete(() => {
    $setupOverlay.classList.add('hidden');
    appendLog('Tools setup complete');
  });

  window.soil.onSetupError((data) => {
    $setupMessage.textContent = `Setup failed: ${data.error}`;
    $setupMessage.classList.add('error');
    $btnRetrySetup.classList.remove('hidden');
    $btnSkipSetup.classList.remove('hidden');
  });

  // Editing (and syncing, if Git is available) works without the LaTeX tools
  $btnSkipSetup.addEventListener('click', () => {
    $setupOverlay.classList.add('hidden');
    appendLog('Continuing without all tools — setup runs again next time Soil starts', 'warn');
  });

  $btnRetrySetup.addEventListener('click', async () => {
    $btnRetrySetup.classList.add('hidden');
    $setupMessage.classList.remove('error');
    $setupMessage.textContent = 'Retrying…';
    $setupBar.style.width = '0%';
    await window.soil.retrySetup();
  });
}

// ── Bootstrap ────────────────────────────────────────────────

(async function main () {
  showScreen('welcome');
  // Wire the UI first: setup events can arrive before the editor has loaded
  wireSetup();
  wireEvents();
  initGutter();
  initLogToggle();
  initDialogs();
  await Promise.all([initMonaco(), initPdfJs()]);
  appendLog('Soil is ready');

  // Load recent projects on welcome screen
  loadRecentProjects();

  // Check if session is still valid from a previous run
  // (cookies persisted by Chromium in the named partition)
  try {
    const session = await window.soil.overleafCheckSession();
    if (session.loggedIn) {
      const label = session.displayName || session.email || 'Overleaf user';
      setAccount(label);
      appendLog(`Session restored — signed in as ${label}`);
      loadOverleafProjects();
    }
  } catch { /* offline or first run */ }

  // Poll sync status periodically
  setInterval(pollSyncStatus, 5000);

  // ── Ollama auto-detection ──
  try {
    _ollamaPrefs = await window.soil.ollamaGetPrefs();
    const running = await ollamaDetect();
    if (running) {
      appendLog(`Ollama detected — ${_ollamaModels.length} model(s) available`);
    } else if (_ollamaPrefs.autoStart === 'always' && !_ollamaPrefs.neverAsk) {
      // Try to auto-start
      const startResult = await window.soil.ollamaStart();
      if (startResult.ok) {
        _ollamaRunning = true;
        await ollamaLoadModels();
        appendLog('Ollama auto-started');
      }
    }
  } catch { /* Ollama not available — that's fine */ }
})();
