const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { execFileSync } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'soil tools-'));
require('./stub-electron')(home);
const { ToolManager, tinyTexFile } = require('../src/tool-manager');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const win = process.platform === 'win32';

/** A tlmgr that only records how it was called */
function fakeTlmgr (tm) {
  const bin = path.join(tm.texDir, 'bin', 'test');
  const log = path.join(home, 'calls.txt');
  fs.mkdirSync(bin, { recursive: true });
  if (win) fs.writeFileSync(path.join(bin, 'tlmgr.bat'), `@echo %*>>"${log}"\r\n`);
  else fs.writeFileSync(path.join(bin, 'tlmgr'), `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o755 });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '');
}

test('names taken from a LaTeX log can never run commands', async () => {
  const tm    = new ToolManager();
  const calls = fakeTlmgr(tm);
  const out   = path.join(home, 'pwned');
  const cwd   = process.cwd();
  process.chdir(home);
  try {
    await tm.autoInstallFromLog([
      "`x&echo hi>pwned&.sty' not found", "`x|echo hi>pwned.sty' not found", "`$(touch pwned).sty' not found",
      "`x;touch pwned;.sty' not found", "`%PATH%.sty' not found", "`--help.sty' not found", "`lipsum.sty' not found"
    ].join('\n'));
  } finally { process.chdir(cwd); }
  assert.equal(fs.existsSync(out), false);
  assert.equal(calls().trim(), 'install lipsum');
  await assert.rejects(tm._runTlmgr(['install', 'a&b']), /unsafe/);
});

test('a missing package is not retried on every compile', async () => {
  const tm = new ToolManager();
  tm.installPackages = async () => 0;
  let searches = 0;
  tm._searchPackageForFile = async () => { searches++; return null; };
  await tm.autoInstallFromLog("`nosuch.sty' not found");
  await tm.autoInstallFromLog("`nosuch.sty' not found");
  assert.equal(searches, 1);
});

test('extraction handles both archive layouts and replaces old installs', async () => {
  const tm  = new ToolManager();
  const tar = win ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  const src = path.join(home, 'src');
  fs.mkdirSync(path.join(src, '.TinyTeX', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, '.TinyTeX', 'bin', 'pdflatex'), '');
  execFileSync(tar, ['-cf', path.join(home, 'root.tar'), '-C', src, '.TinyTeX']);
  fs.mkdirSync(path.join(src, 'cmd'));
  fs.writeFileSync(path.join(src, 'cmd', 'git.exe'), '');
  execFileSync(tar, ['-cf', path.join(home, 'flat.tar'), '-C', src, 'cmd', '.TinyTeX']);

  const dest = path.join(home, 'out');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'old'), '');
  await tm._extract(path.join(home, 'root.tar'), dest);
  assert.deepEqual(fs.readdirSync(dest), ['bin']);
  await tm._extract(path.join(home, 'flat.tar'), dest);
  assert.ok(fs.existsSync(path.join(dest, 'cmd', 'git.exe')));
});

test('one failing download does not stop the other', async () => {
  const tm = new ToolManager();
  Object.defineProperties(tm, { isTexInstalled: { value: false }, isGitInstalled: { value: false } });
  let git = false;
  tm._installTinyTeX = async () => { throw new Error('download failed (HTTP 404)'); };
  tm._installMinGit  = async () => { git = true; };
  await assert.rejects(tm.ensureTools(), /TinyTeX: download failed \(HTTP 404\)/);
  assert.equal(git, true);
});

test('TinyTeX is kept out of folders with accents, where it cannot run', { skip: !win }, () => {
  const tm = new ToolManager();
  assert.equal(tm.texDir, path.join(home, 'tools', 'TinyTeX'));
  tm._toolsDir = 'C:\\Users\\José\\AppData\\Roaming\\soil\\tools';
  assert.match(tm.texDir, /^[\x20-\x7e]+\\Soil\\[0-9a-f]{8}\\TinyTeX$/);
});

test('there is a TinyTeX build for every platform Soil ships on', () => {
  assert.equal(tinyTexFile('win32', 'x64'), 'TinyTeX-1-windows.exe');
  assert.equal(tinyTexFile('darwin', 'arm64'), 'TinyTeX-1-darwin.tar.xz');
  assert.equal(tinyTexFile('linux', 'x64'), 'TinyTeX-1-linux-x86_64.tar.xz');
  assert.equal(tinyTexFile('linux', 'arm64'), 'TinyTeX-1-linux-arm64.tar.xz');
});
