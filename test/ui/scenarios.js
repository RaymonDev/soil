// Each scenario drives the real UI and throws if something is wrong.
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const { execFileSync } = require('child_process');

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=Co', '-c', 'user.email=co@example.invalid', ...args], { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
const onOverleaf = (dir) => { git(dir, 'fetch', '--quiet'); return git(dir, 'show', 'origin/master:main.tex').replace(/\r\n/g, '\n'); };

function coauthorPushes (dir, from, to) {
  git(dir, 'pull', '--quiet', '--ff-only');
  const file = path.join(dir, 'main.tex');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(from, to));
  git(dir, 'commit', '--quiet', '-am', 'from co-author');
  git(dir, 'push', '--quiet');
}

/** Click Push and confirm; resolves with the resulting sync status */
async function pushFromUi (page) {
  await page.click('#btn-push');
  await page.until(async () => !(await page.hidden('#push-dialog')), 'push dialog');
  await page.click('#btn-push-confirm');
  await page.until(async () => /Pushing/.test(await page.text('#sync-indicator')), 'push to start');
  return page.until(async () => {
    const text = await page.text('#sync-indicator');
    return /Pushed|Error|Nothing|Conflict|locally|Token/.test(text) && text;
  }, 'push to finish', 25000);
}

module.exports = {
  async startsOffline (page) {
    assert.equal(await page.run(() => typeof monaco), 'object');
    assert.doesNotMatch(await page.log(), /failed to load/i);
    assert.deepEqual(page.problems, []);
    await page.click('#btn-clone');
    assert.equal(await page.hidden('#clone-dialog'), false);
  },

  async imagesStayIntact (page, { dir, noMain }) {
    const png = path.join(dir, 'fig.png'), before = fs.readFileSync(png);
    await page.open(dir);
    await page.click('#file-tree li[data-path="fig.png"]');
    await page.sleep(1500);
    assert.deepEqual(fs.readFileSync(png), before, 'clicking an image must not change it');
    assert.match(await page.log(), /fig\.png is not a text file/);

    const bib = path.join(dir, 'latin.bib'), bibBefore = fs.readFileSync(bib);
    await page.click('#file-tree li[data-path="latin.bib"]');
    await page.sleep(1500);
    assert.deepEqual(fs.readFileSync(bib), bibBefore, 'opening a file must not change it');

    await page.open(noMain);
    await page.sleep(1500);
    assert.deepEqual(fs.readFileSync(path.join(noMain, 'a-figure.png')), before, 'opening a project must not change images');
    assert.match(await page.editor(), /thesis body/);
  },

  async switchingKeepsEdits (page, { dir, other }) {
    const read = (d, f) => fs.readFileSync(path.join(d, f), 'utf-8');
    await page.open(dir);
    await page.type('TYPED IN MAIN');
    await page.click('#file-tree li[data-path="other.tex"]');
    await page.sleep(500);
    assert.match(read(dir, 'main.tex'), /TYPED IN MAIN/);
    assert.equal(read(dir, 'other.tex'), 'other\n');

    // Same for switching project: late text must go to the project it came from
    await page.type('TYPED IN OTHER');
    await page.open(other);
    assert.match(read(dir, 'other.tex'), /TYPED IN OTHER/);
    assert.equal(read(other, 'main.tex'), 'second project\n');
    assert.equal(fs.existsSync(path.join(other, 'other.tex')), false);
  },

  async coauthorEditsSurvive (page, { dir, coauthor }) {
    const push = () => pushFromUi(page);
    await page.open(dir);
    coauthorPushes(coauthor, 'line 2', 'COAUTHOR');
    await page.type('my edit\n');
    assert.match(await push(), /Pushed/);
    assert.match(await page.editor(), /COAUTHOR[\s\S]*my edit/, 'the editor must show what the sync brought in');
    await page.type('x');
    assert.match(await push(), /Pushed/);
    assert.match(onOverleaf(coauthor), /COAUTHOR[\s\S]*my edit\nx/);

    // Pull: same, with unsaved text in the editor
    coauthorPushes(coauthor, 'line 4', 'SECOND');
    await page.type(' unsaved');
    await page.click('#btn-pull');
    await page.until(async () => /Up to date/.test(await page.text('#sync-indicator')), 'pull');
    assert.match(await page.editor(), /COAUTHOR[\s\S]*SECOND[\s\S]*x unsaved/);
    await page.type('!');
    await page.sleep(1200);
    assert.match(fs.readFileSync(path.join(dir, 'main.tex'), 'utf-8'), /SECOND[\s\S]*x unsaved!/);
  },

  async conflictsAreShown (page, { dir, coauthor }) {
    await page.open(dir);
    coauthorPushes(coauthor, 'line 5', 'THEIRS');
    await page.replace('line 5', 'MINE');
    assert.match(await pushFromUi(page), /Conflict/);
    await page.until(async () => !(await page.hidden('#conflict-dialog')), 'conflict dialog');
    assert.match(await page.text('#conflict-files'), /main\.tex/);
    await page.click('#btn-conflict-close');
    assert.match(await page.editor(), /<{7} [\s\S]*MINE[\s\S]*THEIRS/);
    assert.match(await pushFromUi(page), /Conflict/);
    await page.click('#btn-conflict-close');
    await page.replace(/<{7}[\s\S]*>{7}[^\n]*/.source, 'BOTH', true);
    assert.match(await pushFromUi(page), /Pushed/);
    assert.match(onOverleaf(coauthor), /BOTH/);
    assert.doesNotMatch(onOverleaf(coauthor), /<{7}|>{7}/);
  },

  async offlineThenOnline (page, { dir, coauthor }) {
    page.control.online = false;
    await page.open(dir);
    await page.type('written offline');
    await page.click('#btn-push');
    await page.until(async () => /will push when back online/.test(await page.log()), 'local commit');
    page.control.online = true;
    await page.until(async () => !(await page.hidden('#back-online-dialog')), 'back-online dialog');
    await page.click('#btn-online-sync');
    await page.until(async () => !(await page.hidden('#push-dialog')), 'push dialog');
    assert.match(await page.text('#push-changed-files'), /1 earlier commit waiting/);
    await page.click('#btn-push-confirm');
    await page.until(async () => /Push \+ Commit complete/.test(await page.log()), 'push');
    assert.match(onOverleaf(coauthor), /written offline/);
  },

  async tokenIsEncrypted (page) {
    const data = page.app.getPath('userData');
    const legacy = path.join(data, '.soil-git-token'), stored = path.join(data, '.soil-git-token.enc');
    const encrypts = require('electron').safeStorage.isEncryptionAvailable();
    if (process.platform !== 'linux') assert.equal(encrypts, true);   // Linux needs a keyring for it
    assert.equal(fs.existsSync(legacy), !encrypts, 'the plain file from older versions is replaced');
    assert.equal((await page.run(() => window.soil.getGitToken())).masked, 'olp_' + '•'.repeat(12) + '7890');
    if (encrypts) assert.doesNotMatch(fs.readFileSync(stored, 'latin1'), /olp_/);
    else assert.equal(fs.statSync(legacy).mode & 0o077, 0, 'only the user can read it');
    await page.run(() => window.soil.clearGitToken());
    assert.equal(fs.existsSync(stored) || fs.existsSync(legacy), false);
    assert.equal((await page.run(() => window.soil.getGitToken())).hasToken, false);
  },

  async compilesWholeProject (page, { dir, other }) {
    const state    = () => page.run(() => document.getElementById('compile-indicator').dataset.state);
    const compiled = () => page.until(async () => ['ok', 'error'].includes(await state()) && page.text('#compile-indicator'), 'compile', 25000);
    const pageInfo = () => page.text('#pdf-page-info');
    const compile  = async () => { await page.click('#btn-compile'); await page.sleep(100); return compiled(); };

    await page.open(dir);
    assert.equal(await compiled(), 'Compiled');
    await page.until(async () => await pageInfo() === '1 / 3', 'PDF preview');
    await page.click('#pdf-next');
    await page.until(async () => await pageInfo() === '2 / 3', 'next page');

    // From a chapter, with text that has not been saved yet
    await page.click('#file-tree li[data-path="chapters/one.tex"]');
    await page.until(async () => /first chapter/.test(await page.editor()), 'chapter');
    await page.type('\\newpage more');
    assert.equal(await compile(), 'Compiled');
    await page.until(async () => await pageInfo() === '2 / 4', 'same page of the new PDF');

    await page.type('\n\n\\oops\n');
    assert.equal(await compile(), 'Compiled with errors');
    assert.equal(await page.run(() => document.getElementById('log-panel').classList.contains('collapsed')), false, 'problems are shown');
    assert.match(await page.text('.compile-issue'), /Undefined control sequence \\oops.*chapters\/one\.tex:3/);
    await page.click('#file-tree li[data-path="main.tex"]');
    await page.until(async () => /documentclass/.test(await page.editor()), 'main.tex');
    await page.click('.compile-issue');
    await page.until(async () => /first chapter/.test(await page.editor()), 'jump to the chapter');
    assert.equal(await page.run(() => monaco.editor.getEditors()[0].getPosition().lineNumber), 3);

    // Another project must not show this one's PDF, even if it is still loading
    for (const wait of [0, 20, 60]) {
      await page.open(dir);
      assert.equal(await compile(), 'Compiled with errors');
      await page.sleep(wait);
      await page.open(other);
      assert.equal(await pageInfo(), '—');
    }
    assert.deepEqual(page.problems, []);
  },

  async chatKeepsAnswersApart (page) {
    const requests = [];
    const server = require('http').createServer((req, res) => {
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'mock', size: 1 }] }));
      let body = '';
      req.on('data', d => { body += d; }).on('end', () => {
        requests.push(JSON.parse(body));
        res.write(JSON.stringify({ message: { content: `answer ${requests.length}` } }) + '\n');
        res.end(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
      });
    });
    await new Promise((resolve, reject) => server.listen(11434, '127.0.0.1', resolve).on('error', reject));
    await page.click('#btn-ai');
    await page.until(() => page.run(() => document.getElementById('ai-model-select').value === 'mock'), 'model list');
    for (const n of [1, 2, 3]) {
      await page.run((q) => { document.getElementById('ai-input').value = q; document.getElementById('ai-send').click(); }, `question ${n}`);
      await page.until(async () => requests.length === n && await page.hidden('#ai-cancel'), 'answer');
    }
    assert.deepEqual(await page.run(() => [...document.querySelectorAll('.ai-msg')].map(e => e.textContent)),
      ['question 1', 'answer 1', 'question 2', 'answer 2', 'question 3', 'answer 3']);
    assert.deepEqual(requests[2].messages.slice(1).map(m => m.content.split('\n')[0]),
      ['question 1', 'answer 1', 'question 2', 'answer 2', 'question 3']);
  },

  async worksFromTheKeyboard (page, { dir }) {
    const press = (key) => page.run((k) => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); }, key);
    const focused = () => page.run(() => document.activeElement.id);
    await page.click('#btn-clone');
    await page.until(async () => await focused() === 'git-url', 'focus in the dialog');
    assert.equal(await page.run(() => document.getElementById('welcome-screen').inert), true, 'the page behind a dialog is out of reach');
    await press('Escape');
    assert.equal(await page.hidden('#clone-dialog'), true);
    await page.until(async () => !(await page.run(() => document.getElementById('welcome-screen').inert)), 'page to be usable again');

    // Folders open and close, and show the file being edited
    await page.open(dir);
    const files = () => page.run(() => [...document.querySelectorAll('#file-tree li[data-path]')].map(li => li.dataset.path));
    assert.deepEqual(await files(), ['parts/deep/two.tex', 'parts/one.tex', 'main.tex']);
    await page.run(() => document.querySelector('#file-tree li[data-dir="parts"]').focus());
    await press('Enter');
    assert.deepEqual(await files(), ['main.tex']);
    await page.run(() => { const s = document.getElementById('file-select'); s.value = 'parts/deep/two.tex'; s.dispatchEvent(new Event('change')); });
    await page.until(async () => /second part/.test(await page.editor()), 'file');
    assert.equal((await files()).length, 3);
    assert.equal(await page.run(() => document.querySelector('#file-tree li.active').dataset.path), 'parts/deep/two.tex');
  },

  async themesReachEveryPart (page) {
    const { nativeTheme } = require('electron');
    const colours = () => page.run(() => ({
      page: getComputedStyle(document.body).backgroundColor,
      editor: getComputedStyle(document.querySelector('.monaco-editor .monaco-editor-background')).backgroundColor,
      sheet: getComputedStyle(document.getElementById('editor-pane')).backgroundColor
    }));
    const seen = {}, system = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    // Ends on the theme the system doesn't use, so that going back to it changes something
    for (const theme of system === 'dark' ? ['dark', 'light'] : ['light', 'dark']) {
      await page.click(`.theme-btn[data-theme="${theme}"]`);
      await page.until(() => nativeTheme.themeSource === theme, 'window theme');
      await page.sleep(200);
      seen[theme] = await colours();
      assert.equal(seen[theme].editor, seen[theme].sheet, 'the editor matches its pane');
    }
    assert.notDeepEqual(seen.light, seen.dark);
    await page.click('.theme-btn[data-theme="system"]');
    await page.until(() => nativeTheme.themeSource === 'system', 'window theme');
    // A hidden window only hears about the change when it draws a frame
    await page.win.webContents.capturePage(undefined, { stayHidden: true });
    await page.sleep(300);
    assert.deepEqual(await colours(), seen[system]);
    assert.deepEqual(page.problems, []);
  },

  async linksOpenInBrowser (page) {
    const opened = [];
    require('electron').shell.openExternal = async (url) => { opened.push(url); };
    await page.click('#btn-ollama-get');
    await page.until(() => opened.length, 'link');
    assert.deepEqual(opened, ['https://ollama.com/download']);
    const help = require('electron').Menu.getApplicationMenu().items.find(i => i.label === 'Help');
    help.submenu.items[0].click();
    assert.equal(opened[1], 'https://github.com/RaymonDev/soil');
  },

  async setupCanBeSkipped (page) {
    await page.until(async () => !(await page.hidden('#btn-skip-setup')), 'setup error');
    assert.equal(await page.hidden('#setup-overlay'), false);
    assert.match(await page.text('#setup-message'), /HTTP 404/);
    await page.click('#btn-skip-setup');
    assert.equal(await page.hidden('#setup-overlay'), true);
  },

  async closingKeepsEdits (page, { dir }) {
    await page.open(dir);
    await page.type('LAST WORDS');
    const closed = new Promise(r => page.win.once('closed', r));
    page.app.once('will-quit', (e) => e.preventDefault());   // let this scenario finish
    page.win.close();
    await closed;
    assert.match(fs.readFileSync(path.join(dir, 'main.tex'), 'utf-8'), /LAST WORDS/);
  }
};
