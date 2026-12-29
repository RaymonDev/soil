const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { resolveInside, readTextFile, writeTextFile } = require('../src/project-files');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soil-files-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('images and binary data are never opened as text', () => {
  fs.writeFileSync(path.join(dir, 'fig.png'), 'x');
  fs.writeFileSync(path.join(dir, 'odd.tex'), Buffer.from([65, 0, 66]));
  assert.equal(readTextFile(path.join(dir, 'fig.png')).notText, true);
  assert.equal(readTextFile(path.join(dir, 'odd.tex')).notText, true);
});

test('Latin-1, UTF-8 and BOM files survive a read and write byte for byte', () => {
  const samples = {
    'latin.bib': Buffer.from('author = {José}\r\n', 'latin1'),
    'utf8.tex' : Buffer.from('naïve — “ok”\n', 'utf-8'),
    'bom.tex'  : Buffer.from('\ufeffhello\n', 'utf-8')
  };
  for (const [name, bytes] of Object.entries(samples)) {
    const full = path.join(dir, name);
    fs.writeFileSync(full, bytes);
    const read = readTextFile(full);
    writeTextFile(full, read.content, read.encoding);
    assert.deepEqual(fs.readFileSync(full), bytes, name);
  }
});

test('a Latin-1 file switches to UTF-8 instead of losing new characters', () => {
  const full = path.join(dir, 'grow.bib');
  assert.equal(writeTextFile(full, 'José → 東京', 'latin1'), 'utf-8');
  assert.equal(fs.readFileSync(full, 'utf-8'), 'José → 東京');
});

test('paths outside the project or inside .git are refused', () => {
  for (const bad of ['../x.tex', 'a/../../x.tex', path.resolve(dir, '..', 'x.tex'), '.git/hooks/pre-commit', '']) {
    assert.throws(() => resolveInside(dir, bad), undefined, bad);
  }
  assert.equal(resolveInside(dir, 'chapters/..intro.tex'), path.join(dir, 'chapters', '..intro.tex'));
});
