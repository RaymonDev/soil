const { describe, it, after } = require('node:test');
const { spawn } = require('child_process');
const fs   = require('fs');
const os   = require('os');
const path = require('path');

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

function run (scenario, input, env = {}) {
  return new Promise((resolve, reject) => {
    const data  = fs.mkdtempSync(path.join(root, 'profile-'));
    const child = spawn(require('electron'), [path.join(__dirname, 'harness.js')], {
      env: { ...process.env, ...env, SOIL_TEST_DATA: data, SOIL_TEST_SCENARIO: scenario, SOIL_TEST_INPUT: JSON.stringify(input) }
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

describe('app', { concurrency: 3 }, () => {
  it('starts and responds with no network', () => run('startsOffline', {}));

  it('never rewrites images or files that were only opened', () => run('imagesStayIntact', {
    dir   : project('images', { 'main.tex': 'main\n', 'fig.png': png, 'latin.bib': Buffer.from('author = {José}\n', 'latin1') }),
    noMain: project('nomain', { 'a-figure.png': png, 'thesis.tex': 'thesis body\n' })
  }));

  it('keeps edits when switching file or project', () => run('switchingKeepsEdits', {
    dir  : project('switch', { 'main.tex': 'main\n', 'other.tex': 'other\n' }),
    other: project('switch2', { 'main.tex': 'second project\n' })
  }));

  it('keeps edits when the window closes', () => run('closingKeepsEdits', {
    dir: project('close', { 'main.tex': 'main\n' })
  }));
});
