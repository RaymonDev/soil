// ─────────────────────────────────────────────────────────────
//  Soil — Main document detection
//  Chapters can't be compiled on their own, so work out which file to compile.
// ─────────────────────────────────────────────────────────────
const fs   = require('fs');
const path = require('path').posix;           // project paths always use "/"
const { join } = require('path');
const { listProjectFiles } = require('./project-files');

// These classes mark a file as part of a larger document
const PART_CLASSES = new Set(['subfiles', 'standalone']);

/**
 * @param {string} dir – project folder
 * @param {string} [current] – file open in the editor, relative to the project
 * @returns {string|null} the .tex file to compile, relative to the project
 */
function findMainTex (dir, current) {
  const tex   = listProjectFiles(dir).filter(f => /\.tex$/i.test(f));
  const cache = new Map();
  const read  = (file) => {
    if (!cache.has(file)) {
      let raw = '';
      try { raw = fs.readFileSync(join(dir, file), 'latin1'); } catch { /* unreadable */ }
      cache.set(file, { raw, code: raw.replace(/(^|[^\\])%.*$/gm, '$1') });
    }
    return cache.get(file);
  };
  const documentClass = (f) => /\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*([^}\s]*)/.exec(read(f).code)?.[1];
  const hasBody = (f) => /\\begin\s*\{document\}/.test(read(f).code);
  const isMain  = (f) => hasBody(f) && !PART_CLASSES.has(documentClass(f));

  if (current && tex.includes(current)) {
    // "% !TeX root = ../main.tex", understood by most LaTeX editors
    const root = /^\s*%\s*!\s*TeX\s+root\s*=\s*(.+?)\s*$/im.exec(read(current).raw.slice(0, 2000))?.[1];
    if (root) {
      const target = path.normalize(path.join(path.dirname(current), root.replace(/\\/g, '/')));
      if (tex.includes(target)) return target;
    }
    if (isMain(current)) return current;
  } else {
    current = null;
  }

  const byDepth = (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b);
  const mains   = tex.filter(isMain).sort(byDepth);
  if (!mains.length) {
    if (current && hasBody(current)) return current;    // e.g. a folder of standalone figures
    return tex.includes('main.tex') ? 'main.tex' : null;
  }

  /** Does `main` pull in `current`, directly or through other files? */
  const includes = (main) => {
    const base = path.dirname(main), seen = new Set(), queue = [main];
    while (queue.length) {
      const file = queue.pop();
      if (file === current) return true;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const [, name] of read(file).code.matchAll(/\\(?:input|include|subfile)\s*\{\s*([^}]+?)\s*\}/g)) {
        for (const from of [base, path.dirname(file)]) {
          const target = path.normalize(path.join(from, /\.tex$/i.test(name) ? name : name + '.tex'));
          if (tex.includes(target)) queue.push(target);
        }
      }
    }
    return false;
  };

  const users = current ? mains.filter(includes) : [];
  const pool  = users.length ? users : mains;
  return pool.includes('main.tex') ? 'main.tex' : pool[0];
}

module.exports = { findMainTex };
