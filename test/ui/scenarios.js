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
    assert.equal(fs.existsSync(legacy), false, 'the plain file from older versions is replaced');
    assert.equal((await page.run(() => window.soil.getGitToken())).masked, 'olp_' + '•'.repeat(12) + '7890');
    assert.doesNotMatch(fs.readFileSync(stored, 'latin1'), /olp_/);
    await page.run(() => window.soil.clearGitToken());
    assert.equal(fs.existsSync(stored), false);
    assert.equal((await page.run(() => window.soil.getGitToken())).hasToken, false);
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
