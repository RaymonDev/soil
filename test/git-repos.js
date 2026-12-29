// Real repositories for sync tests: a bare "Overleaf" and two computers, A and B.
// Runs Git without the developer's own settings, like a new user's machine.
const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'soil-git-'));
process.env.HOME = process.env.USERPROFILE = process.env.XDG_CONFIG_HOME = home;
for (const key of ['HOMEDRIVE', 'HOMEPATH', 'EMAIL']) delete process.env[key];
// No identity, and no credential manager opening login windows during tests
fs.writeFileSync(path.join(home, '.gitconfig'), '[credential]\n\thelper =\n');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

const { SyncEngine } = require('../src/sync-engine');

function git (cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=t@example.invalid', ...args],
    { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const BODY = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';

/** Built once, then copied: starting Git processes is slow on Windows */
let template = null;
function makeTemplate () {
  const root   = path.join(home, 'template');
  const remote = path.join(root, 'overleaf.git');
  fs.mkdirSync(root);
  git(root, 'init', '--quiet', '--bare', '-b', 'master', remote);
  git(root, 'clone', '--quiet', remote, 'A');
  const seed = path.join(root, 'A');
  git(seed, 'checkout', '--quiet', '-B', 'master');
  fs.writeFileSync(path.join(seed, 'main.tex'), BODY);
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'start');
  git(seed, 'push', '--quiet', '-u', 'origin', 'master');
  fs.cpSync(seed, path.join(root, 'B'), { recursive: true });
  return root;
}

function setup () {
  template ??= makeTemplate();
  const root   = fs.mkdtempSync(path.join(home, 'r-'));
  const remote = path.join(root, 'overleaf.git');
  fs.cpSync(template, root, { recursive: true });

  const clone = (name) => {
    const dir = path.join(root, name);
    const config = path.join(dir, '.git', 'config');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf-8').replace(/^(\s*url = ).*$/m, () => '\turl = ' + remote.replace(/\\/g, '/')));
    return {
      dir,
      write : (file, text) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
      },
      edit  : (from, to) => fs.writeFileSync(path.join(dir, 'main.tex'), fs.readFileSync(path.join(dir, 'main.tex'), 'utf-8').replace(from, to)),
      read  : (file) => fs.readFileSync(path.join(dir, file), 'utf-8').replace(/\r\n/g, '\n'),
      has   : (file) => fs.existsSync(path.join(dir, file)),
      git   : (...args) => git(dir, ...args),
      engine: (opts = {}, online = true) => {
        const engine = new SyncEngine(dir, () => {}, { getMainTex: () => 'main.tex', ...opts });
        engine._checkNetwork = async () => online;
        return engine;
      }
    };
  };
  return {
    A: clone('A'), B: clone('B'), remote,
    onOverleaf   : (file) => git(remote, 'show', `master:${file}`),
    overleafFiles: () => git(remote, 'ls-tree', '-r', '--name-only', 'master').split('\n')
  };
}

module.exports = { setup, git, home, BODY };
