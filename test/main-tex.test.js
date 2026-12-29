const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { findMainTex } = require('../src/main-tex');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soil-main-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const doc = (body = '', cls = 'article') => `\\documentclass[11pt]{${cls}}\n\\begin{document}\n${body}\n\\end{document}\n`;
function project (files) {
  const dir = fs.mkdtempSync(path.join(root, 'p-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('a chapter compiles the document it belongs to', () => {
  const dir = project({
    'main.tex': doc('unrelated'), 'thesis.tex': doc('\\include{chapters/one}'),
    'chapters/one.tex': '\\input{chapters/part}', 'chapters/part.tex': 'text', 'loose.tex': 'text'
  });
  assert.equal(findMainTex(dir, 'chapters/part.tex'), 'thesis.tex');
  assert.equal(findMainTex(dir, 'thesis.tex'), 'thesis.tex');
  assert.equal(findMainTex(dir, 'loose.tex'), 'main.tex');
  assert.equal(findMainTex(dir), 'main.tex');
});

test('subfiles, standalone figures and "TeX root" comments', () => {
  const dir = project({
    'report/main.tex': doc('\\subfile{sections/a}'), 'report/sections/a.tex': doc('x', 'subfiles'),
    'other/paper.tex': doc(), 'other/notes.tex': '% !TeX root = ../report/main.tex\ntext'
  });
  assert.equal(findMainTex(dir, 'report/sections/a.tex'), 'report/main.tex');
  assert.equal(findMainTex(dir, 'other/notes.tex'), 'report/main.tex');
  const figures = project({ 'fig1.tex': doc('', 'standalone'), 'fig2.tex': doc('', 'standalone') });
  assert.equal(findMainTex(figures, 'fig2.tex'), 'fig2.tex');
});

test('comments and separate preambles do not confuse it', () => {
  const dir = project({ 'preamble.tex': '\\documentclass{article}\n', 'paper.tex': '\\input{preamble}\n\\begin{document}x\\end{document}', 'a.tex': `% ${doc().replace(/\n/g, '\n% ')}` });
  assert.equal(findMainTex(dir, 'preamble.tex'), 'paper.tex');
  assert.equal(findMainTex(project({ 'refs.bib': '' })), null);
});
