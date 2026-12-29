const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { LatexCompiler } = require('../src/latex-compiler');
const texBinDir = require('./find-tex');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soil-tex-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const doc = (body, preamble = '') => `\\documentclass{article}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;
function project (files) {
  const dir = fs.mkdtempSync(path.join(root, 'tesis de José '));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  const asked = [];
  const tools = { texBinDir, toolPATH: [texBinDir, process.env.PATH].join(path.delimiter), autoInstallFromLog: async (log) => { asked.push(log); return []; } };
  return { dir, write, asked, compiler: new LatexCompiler(dir, () => {}, tools) };
}

it('reads errors and warnings from the log', () => {
  const { compiler } = project({});
  const { errors, warnings } = compiler._parseLogIssues([
    './main.tex:5: Undefined control sequence.', 'l.5 Some text \\notacommand', '               more',
    './chapters/a b.tex:6: Missing $ inserted.', './main.tex:7: LaTeX Error: Environment foo undefined.',
    './main.tex:7:  ==> Fatal error occurred, no output PDF file produced!',
    "LaTeX Warning: Reference `fig:a' on page 1 undefined on input line 12.", 'LaTeX Warning: There were undefined references.',
    "! LaTeX Error: File `x.sty' not found.", 'Overfull \\hbox (12.3pt too wide) in paragraph at lines 20--21', 'Package: foo 2026/01/01 v1: thing'
  ].join('\n'), 'main.tex');
  assert.deepEqual(errors, [
    { file: 'main.tex', line: 5, message: 'Undefined control sequence \\notacommand' },
    { file: 'chapters/a b.tex', line: 6, message: 'Missing $ inserted.' },
    { file: 'main.tex', line: 7, message: 'LaTeX Error: Environment foo undefined.' },
    { file: 'main.tex', line: null, message: "LaTeX Error: File `x.sty' not found." }
  ]);
  assert.deepEqual(warnings, [
    { file: 'main.tex', line: 12, message: "Reference `fig:a' on page 1 undefined" },
    { file: 'main.tex', line: null, message: 'There were undefined references' },
    { file: 'main.tex', line: 20, message: 'Overfull \\hbox (12.3pt too wide)' }
  ]);
});

describe('pdflatex', { concurrency: 4, skip: !texBinDir && 'pdflatex not found' }, () => {
  it('an old PDF does not hide a failed compile', async () => {
    const { compiler, write, asked } = project({ 'main.tex': doc('one') });
    assert.equal((await compiler.compile('main.tex')).ok, true);
    write('main.tex', doc('two', '\\usepackage{zz-no-such-package}'));
    const result = await compiler.compile('main.tex');
    assert.equal(result.ok, false);
    assert.match(result.error, /zz-no-such-package\.sty' not found/);
    assert.equal(asked.length, 1, 'missing packages are looked up');
  });

  it('compiles a document in a subfolder and locates errors in its chapters', async () => {
    const { dir, compiler } = project({ 'my thesis/main.tex': doc('\\input{chapters/one} \\ref{nope}'), 'my thesis/chapters/one.tex': 'fine\n\\notacommand\n' });
    const result = await compiler.compile('my thesis/main.tex');
    assert.equal(result.ok, true);
    assert.equal(result.pdf, path.join(dir, 'my thesis', 'main.pdf'));
    assert.deepEqual(result.errors, [{ file: 'my thesis/chapters/one.tex', line: 2, message: 'Undefined control sequence \\notacommand' }]);
    assert.match(result.warnings[0].message, /Reference `nope' on page 1 undefined/);
  });

  it('file names with accents', async () => {
    const { compiler } = project({ 'tesis.tex': doc('\\input{capítulos/introducción}'), 'capítulos/introducción.tex': 'Año \\oops\n' });
    const result = await compiler.compile('tesis.tex');
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors.map(e => e.file), ['capítulos/introducción.tex']);
  });

  it('a newer compile replaces the running one', async () => {
    const { compiler } = project({ 'main.tex': doc('text') });
    const results = await Promise.all([compiler.compile('main.tex'), compiler.compile('main.tex'), compiler.compile('main.tex')]);
    assert.deepEqual(results.map(r => !!r.cancelled), [true, true, false]);
    assert.equal(results[2].ok, true);
  });
});
