// ─────────────────────────────────────────────────────────────
//  Soil — Project file access
//  Safe path handling and lossless text reading/writing.
// ─────────────────────────────────────────────────────────────
const fs   = require('fs');
const path = require('path');

/** Files the sidebar lists but the text editor must never open */
const NOT_TEXT = /\.(png|jpe?g|gif|pdf|eps)$/i;
const LISTED   = /\.(tex|bib|sty|cls|png|jpg|jpeg|gif|svg|eps|pdf)$/i;

/** Recursively list the project files Soil shows, relative to `dir` */
function listProjectFiles (dir, base = dir) {
  let results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // skip hidden dirs and common build output
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      results = results.concat(listProjectFiles(full, base));
    } else if (LISTED.test(entry.name)) {
      results.push(path.relative(base, full).replace(/\\/g, '/'));
    }
  }
  return results;
}

/** Resolve `relPath` inside `dir`; throws if it escapes the project or enters .git */
function resolveInside (dir, relPath) {
  const full = path.resolve(dir, relPath);
  const rel  = path.relative(dir, full);
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') {
    throw new Error('Path is outside the project');
  }
  if (rel.split(path.sep).some(part => part.toLowerCase() === '.git')) {
    throw new Error('Files inside .git cannot be edited');
  }
  return full;
}

/**
 * Read a text file without losing information.
 * Bytes that are not valid UTF-8 are read as Latin-1, which maps every byte to
 * one character, so writing the file back unchanged gives identical bytes.
 * @returns {{ok:true, content:string, encoding:string} | {ok:false, error:string, notText?:boolean}}
 */
function readTextFile (full) {
  if (NOT_TEXT.test(full)) return { ok: false, notText: true, error: 'Not a text file' };
  const bytes = fs.readFileSync(full);
  if (bytes.includes(0)) return { ok: false, notText: true, error: 'Not a text file' };
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ok: true, content, encoding: 'utf-8' };
  } catch {
    return { ok: true, content: bytes.toString('latin1'), encoding: 'latin1' };
  }
}

/**
 * Write text back in the encoding it was read with. Falls back to UTF-8 when the
 * text now contains characters Latin-1 cannot hold.
 * @returns {string} the encoding actually used
 */
function writeTextFile (full, content, encoding = 'utf-8') {
  const fitsLatin1 = !/[^\u0000-\u00ff]/.test(content);
  const used = encoding === 'latin1' && fitsLatin1 ? 'latin1' : 'utf-8';
  fs.writeFileSync(full, Buffer.from(content, used));
  return used;
}

module.exports = { listProjectFiles, resolveInside, readTextFile, writeTextFile };
