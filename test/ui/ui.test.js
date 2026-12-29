const { describe, it, after } = require('node:test');
const { spawn } = require('child_process');
const fs   = require('fs');
const os   = require('os');
const path = require('path');

const texBinDir = require('../find-tex');
const { setup } = require('../git-repos');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soil-ui-'));
const png  = fs.readFileSync(path.join(__dirname, '..', '..', 'assets', 'icon.png'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function project (name, files) {
  const dir = path.join(root, name);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

function run (scenario, input, profile = {}) {
  return new Promise((resolve, reject) => {
    const data  = fs.mkdtempSync(path.join(root, 'profile-'));
    for (const [file, content] of Object.entries(profile)) fs.writeFileSync(path.join(data, file), content);
    const child = spawn(require('electron'), [path.join(__dirname, 'harness.js')], {
      env: { ...process.env, SOIL_TEST_TEX: texBinDir || '', SOIL_TEST_DATA: data, SOIL_TEST_SCENARIO: scenario, SOIL_TEST_INPUT: JSON.stringify(input) }
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => child.kill(), 50000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(`${scenario} failed\n${out}`));
    });
  });
}

describe('app', { concurrency: 4 }, () => {
  it('starts and responds with no network', () => run('startsOffline', {}));

  it('never rewrites images or files that were only opened', () => run('imagesStayIntact', {
    dir   : project('images', { 'main.tex': 'main\n', 'fig.png': png, 'latin.bib': Buffer.from('author = {José}\n', 'latin1') }),
    noMain: project('nomain', { 'a-figure.png': png, 'thesis.tex': 'thesis body\n' })
  }));

  it('keeps edits when switching file or project', () => run('switchingKeepsEdits', {
    dir  : project('switch', { 'main.tex': 'main\n', 'other.tex': 'other\n' }),
    other: project('switch2', { 'main.tex': 'second project\n' })
  }));

  const repos = () => { const { A, B } = setup(); return { dir: A.dir, coauthor: B.dir }; };

  it('never undoes a co-author\'s edits', () => run('coauthorEditsSurvive', repos()));
  it('shows conflicts and never pushes markers', () => run('conflictsAreShown', repos()));
  it('pushes offline commits once back online', () => run('offlineThenOnline', repos()));

  it('keeps the Overleaf token encrypted', () => run('tokenIsEncrypted', {}, { '.soil-git-token': 'olp_123456781234567890'.slice(0, 16) + '7890' }));

  it('compiles the whole project from any file and keeps the PDF page', { skip: !texBinDir && 'pdflatex not found' }, () => run('compilesWholeProject', {
    dir  : project('multi', {
      'main.tex': '\\documentclass{article}\n\\begin{document}\none\\newpage two\\newpage\n\\input{chapters/one}\n\\end{document}\n',
      'chapters/one.tex': 'the first chapter'
    }),
    other: project('empty', { 'refs.bib': '' })
  }));

  it('keeps AI answers apart', async (t) => {
    const busy = await fetch('http://127.0.0.1:11434/api/tags').then(() => true, () => false);
    if (busy) return t.skip('Ollama is running on this computer');
    await run('chatKeepsAnswersApart', {});
  });
  it('lets the user continue when setup fails', { skip: process.platform !== 'win32' }, () => run('setupCanBeSkipped', {}));
  it('works from the keyboard', () => run('worksFromTheKeyboard', {
    dir: project('tree', { 'main.tex': 'main\n', 'parts/one.tex': 'first part\n', 'parts/deep/two.tex': 'second part\n' })
  }));
  it('applies the theme to the window, the page and the editor', () => run('themesReachEveryPart', {}));
  it('opens links in the browser', () => run('linksOpenInBrowser', {}));

  it('keeps edits when the window closes', () => run('closingKeepsEdits', {
    dir: project('close', { 'main.tex': 'main\n' })
  }));
});
