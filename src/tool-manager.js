// ─────────────────────────────────────────────────────────────
//  Soil — Tool Manager
//  Downloads and manages bundled TinyTeX + MinGit so Soil
//  is fully self-contained with zero external dependencies.
// ─────────────────────────────────────────────────────────────
const { app } = require('electron');
const https   = require('https');
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const { execFile }   = require('child_process');
const { promisify }  = require('util');
const { pipeline }   = require('stream/promises');
const { Transform }  = require('stream');

const execFileP = promisify(execFile);

// ── Downloads ────────────────────────────────────────────────
const TINYTEX_RELEASE = 'https://api.github.com/repos/rstudio/tinytex-releases/releases/tags/daily';
const TINYTEX_FILES   = 'https://github.com/rstudio/tinytex-releases/releases/download/daily/';
const MINGIT_RELEASE  = 'https://api.github.com/repos/git-for-windows/git/releases/latest';

/** Name of the TinyTeX build for a platform */
function tinyTexFile (platform = process.platform, arch = process.arch) {
  if (platform === 'win32')  return 'TinyTeX-1-windows.exe';     // self-extracting 7-Zip archive
  if (platform === 'darwin') return 'TinyTeX-1-darwin.tar.xz';
  return `TinyTeX-1-linux-${arch === 'arm64' ? 'arm64' : 'x86_64'}.tar.xz`;
}

// Missing-file names come from the LaTeX log, which the document controls, so
// only plain file names are accepted and nothing else ever reaches a shell.
const SAFE_FILE_NAME  = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SAFE_TLMGR_ARG  = /^[A-Za-z0-9._+:/=-]+$/;
const RETRY_AFTER_MS  = 10 * 60 * 1000;   // don't retry a package on every compile

// ── Package-name exceptions (.sty → TeX Live package) ────────
const PACKAGE_MAP = {
  'algpseudocode.sty' : 'algorithmicx',
  'algorithm.sty'     : 'algorithms',
  'IEEEtran.cls'      : 'ieeetran',
  'IEEEtran.bst'      : 'ieeetran',
  'tikz.sty'             : 'pgf',
  'pgffor.sty'           : 'pgf',
  'pgfmath.sty'          : 'pgf',
  'amssymb.sty'          : 'amsfonts',
  'revtex4-2.cls'        : 'revtex',
  'aastex631.cls'        : 'aastex',
  'mnras.cls'            : 'mnras',
  'acmart.cls'           : 'acmart',
  'tikzfill.image.sty'   : 'tikzfill',
  'tikzfill.path.sty'    : 'tikzfill',
  'tikzfill.pattern.sty' : 'tikzfill',
};

class ToolManager {
  constructor (log) {
    this.log = log || (() => {});
    this._progressCb = null;
    this._toolsDir = null;
    this._attempted = new Map();   // missing file → time we last tried to install it
  }

  /** Register a progress callback: ({ step, message, percent }) */
  onProgress (cb) { this._progressCb = cb; }

  /** @private */
  _emit (step, message, percent = -1) {
    if (this._progressCb) this._progressCb({ step, message, percent });
    this.log(message);
  }

  // ── Paths ──────────────────────────────────────────────────

  get toolsDir () {
    if (!this._toolsDir) {
      this._toolsDir = path.join(app.getPath('userData'), 'tools');
    }
    return this._toolsDir;
  }

  get texDir () {
    // On Windows, TeX Live cannot run from a folder with accents or other
    // non-ASCII characters, which happens when the user name has them
    if (process.platform === 'win32' && /[^\x20-\x7e]/.test(this.toolsDir)) {
      const user = crypto.createHash('sha256').update(this.toolsDir).digest('hex').slice(0, 8);
      return path.join(process.env.ProgramData || 'C:\\ProgramData', 'Soil', user, 'TinyTeX');
    }
    return path.join(this.toolsDir, 'TinyTeX');
  }

  /** Dynamically find the bin/ subdirectory inside TinyTeX */
  get texBinDir () {
    const binBase = path.join(this.texDir, 'bin');
    try {
      const entries = fs.readdirSync(binBase)
        .filter(e => fs.statSync(path.join(binBase, e)).isDirectory());
      if (entries.length > 0) return path.join(binBase, entries[0]);
    } catch { /* not installed yet */ }
    // Fallback to expected platform directory
    const plat = process.platform === 'win32' ? 'windows'
               : process.platform === 'darwin' ? 'universal-darwin'
               : 'x86_64-linux';
    return path.join(binBase, plat);
  }

  get gitDir () { return path.join(this.toolsDir, 'git'); }

  get gitBinary () {
    if (process.platform === 'win32') {
      const bundled = path.join(this.gitDir, 'cmd', 'git.exe');
      if (fs.existsSync(bundled)) return bundled;
    }
    return 'git';   // macOS / Linux, or Windows before setup — use system git
  }

  /** Full PATH string with bundled tools prepended */
  get toolPATH () {
    const parts = [this.texBinDir];
    if (process.platform === 'win32') {
      parts.push(path.join(this.gitDir, 'cmd'));
    }
    parts.push(process.env.PATH);
    return parts.filter(Boolean).join(path.delimiter);
  }

  // ── Status ─────────────────────────────────────────────────

  get isTexInstalled () {
    const bin = process.platform === 'win32' ? 'pdflatex.exe' : 'pdflatex';
    return fs.existsSync(path.join(this.texBinDir, bin));
  }

  get isGitInstalled () {
    if (process.platform !== 'win32') return true;
    return fs.existsSync(path.join(this.gitDir, 'cmd', 'git.exe'));
  }

  get isReady () { return this.isTexInstalled && this.isGitInstalled; }

  // ── Main entry point ───────────────────────────────────────

  async ensureTools () {
    fs.mkdirSync(this.toolsDir, { recursive: true });

    // Independent of each other: a TinyTeX problem must not leave the user without Git
    const failures = [];
    const step = async (name, installed, install) => {
      if (installed) { this._emit('setup', `${name} already installed ✓`); return; }
      try { await install(); } catch (err) { failures.push(`${name}: ${err.message}`); }
    };
    await step('Git', this.isGitInstalled, () => this._installMinGit());
    await step('TinyTeX', this.isTexInstalled, () => this._installTinyTeX());
    if (failures.length) throw new Error(failures.join(' · '));
  }

  // ── TinyTeX ────────────────────────────────────────────────

  async _installTinyTeX () {
    const name        = tinyTexFile();
    const archivePath = path.join(this.toolsDir, name);

    // 1. Download
    this._emit('tex', 'Downloading TinyTeX…', 0);
    const asset = await this._findAsset(TINYTEX_RELEASE, n => n === name)
      .catch(() => ({ url: TINYTEX_FILES + name }));   // API unavailable — use the direct link
    await this._download(asset, archivePath, 'TinyTeX');

    // 2. Extract, replacing any previous install
    this._emit('tex', 'Extracting TinyTeX (this may take a few minutes)…', -1);
    await this._extract(archivePath, this.texDir);

    // 3. Clean up archive
    try { fs.unlinkSync(archivePath); } catch { /* ok */ }

    // 4. Verify
    if (!this.isTexInstalled) {
      throw new Error('TinyTeX extraction failed — pdflatex not found');
    }

    // 5. Configure package repository (detect TL version → use pretest if needed)
    this._emit('tex', 'Configuring TeX package manager…', -1);
    await this._configureTlmgrRepo();

    // 6. Update tlmgr itself so package installs work reliably
    this._emit('tex', 'Updating TeX package manager…', -1);
    try { await this._runTlmgr(['update', '--self']); } catch { /* non-fatal */ }

    this._emit('tex', 'TinyTeX installed ✓', 100);
  }

  // ── MinGit (Windows only) ─────────────────────────────────

  async _installMinGit () {
    if (process.platform !== 'win32') return;

    this._emit('git', 'Finding latest MinGit release…', 0);
    const asset = await this._findAsset(MINGIT_RELEASE, n => /^MinGit-[\d.]+-64-bit\.zip$/i.test(n));

    const archivePath = path.join(this.toolsDir, 'MinGit.zip');

    // 1. Download
    this._emit('git', 'Downloading MinGit…', 0);
    await this._download(asset, archivePath, 'MinGit');

    // 2. Extract, replacing any previous install
    this._emit('git', 'Extracting MinGit…', -1);
    await this._extract(archivePath, this.gitDir);

    // 3. Clean up
    try { fs.unlinkSync(archivePath); } catch { /* ok */ }

    // 4. Verify
    if (!this.isGitInstalled) {
      throw new Error('MinGit extraction failed — git.exe not found');
    }

    this._emit('git', 'MinGit installed ✓', 100);
  }

  /** Look up a release file: its download URL and the SHA-256 GitHub publishes for it */
  async _findAsset (releaseUrl, matches) {
    const chunks = [];
    for await (const chunk of await this._get(releaseUrl)) chunks.push(chunk);
    const release = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
    const asset   = (release.assets || []).find(a => matches(a.name));
    if (!asset) throw new Error('No matching download in the latest release');
    const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '')?.[1];
    return { url: asset.browser_download_url, sha256 };
  }

  // ── Package management ─────────────────────────────────────

  /** Run a tlmgr command and return { stdout, stderr } */
  async _runTlmgr (args) {
    const bad = args.find(a => !SAFE_TLMGR_ARG.test(a));
    if (bad !== undefined) throw new Error(`Refusing unsafe tlmgr argument: ${bad}`);

    const opts = { timeout: 300_000, env: { ...process.env, PATH: this.toolPATH } };
    if (process.platform !== 'win32') {
      return execFileP(path.join(this.texBinDir, 'tlmgr'), args, opts);
    }
    // .bat files can only run through cmd.exe; every argument was checked above
    const tlmgr = path.join(this.texBinDir, 'tlmgr.bat');
    return execFileP(process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `""${tlmgr}" ${args.join(' ')}"`],
      { ...opts, windowsVerbatimArguments: true, windowsHide: true });
  }

  /**
   * Detect the installed TeX Live year and configure a working repository.
   * During the annual TL freeze/release transition, some CTAN mirrors may
   * be out of sync, so we try multiple mirrors until one succeeds.
   */
  async _configureTlmgrRepo () {
    // Detect TL version from the pdflatex banner
    let tlYear = 0;
    try {
      const bin = path.join(this.texBinDir,
        process.platform === 'win32' ? 'pdflatex.exe' : 'pdflatex');
      const { stdout } = await execFileP(bin, ['--version'], { timeout: 10_000 });
      const m = stdout.match(/TeX Live (\d{4})/);
      if (m) tlYear = parseInt(m[1], 10);
    } catch { /* fallback below */ }

    this.log(`TeX Live ${tlYear || '?'} detected — finding a compatible mirror…`);

    // Ordered list of mirrors to try.  Some may be stale during the annual
    // TeX Live transition period (roughly March–April each year).
    const mirrors = [
      'https://mirror.ctan.org/systems/texlive/tlnet',
      'https://ftp.tu-chemnitz.de/pub/tex/systems/texlive/tlnet',
      'https://ftp.fau.de/ctan/systems/texlive/tlnet',
      'https://mirror.ox.ac.uk/sites/ctan.org/systems/texlive/tlnet',
      'https://ftp.math.utah.edu/pub/tex/systems/texlive/tlnet',
    ];

    for (const repo of mirrors) {
      try {
        // Test by setting the repo (tlmgr validates it immediately)
        await this._runTlmgr(['option', 'repository', repo]);
        this.log(`Repository set: ${repo}`);
        return;  // success — stop trying
      } catch (err) {
        const msg = (err.stderr || err.message || '');
        if (/do not include|Cross release/i.test(msg)) {
          this.log(`Mirror ${repo} has wrong TL version, trying next…`, 'warn');
          continue;
        }
        this.log(`Mirror ${repo} failed: ${msg.substring(0, 120)}`, 'warn');
      }
    }

    this.log('Could not configure a working TeX repository — package installation may fail', 'error');
  }

  /**
   * Install one or more TeX Live packages via tlmgr.
   * @returns {number} count of packages actually installed
   */
  async installPackages (names) {
    if (!names.length) return 0;
    let installed = 0;
    for (const pkg of names) {
      this._emit('pkg', `Installing LaTeX package: ${pkg}…`);
      try {
        const { stdout, stderr } = await this._runTlmgr(['install', pkg]);
        const combined = (stdout || '') + (stderr || '');
        if (/not present in repository/i.test(combined)) {
          this.log(`Package "${pkg}" not in repository — skipping`, 'warn');
        } else if (/do not include the version|Cross release/i.test(combined)) {
          this.log(`tlmgr version mismatch for ${pkg}: ${combined.trim()}`, 'warn');
        } else {
          this.log(`Installed ${pkg} ✓`);
          installed++;
        }
      } catch (err) {
        const msg = (err.stderr || err.message || '').trim();
        if (/not present in repository/i.test(msg)) {
          this.log(`Package "${pkg}" not in repository — skipping`, 'warn');
        } else {
          this.log(`tlmgr install ${pkg} failed: ${msg}`, 'error');
        }
      }
    }
    return installed;
  }

  /**
   * Parse a pdflatex log for missing .sty / .cls files,
   * map them to TeX Live package names, and install them.
   * @returns {string[]} package names that were installed
   */
  async autoInstallFromLog (logOutput) {
    const now = Date.now();
    const missing = this._parseMissingFiles(logOutput)
      .filter(f => now - (this._attempted.get(f) ?? -Infinity) > RETRY_AFTER_MS);
    if (!missing.length) return [];
    for (const f of missing) this._attempted.set(f, now);

    // Resolve file names → TeX Live package names
    const pkgs = [...new Set(missing.map(f => this._fileToPackage(f)))];

    this.log(`Auto-installing ${pkgs.length} missing package(s): ${pkgs.join(', ')}`);
    let installed = await this.installPackages(pkgs);

    // For any that failed, try `tlmgr search --file` to discover the real package
    if (installed < pkgs.length) {
      for (const file of missing) {
        const resolved = await this._searchPackageForFile(file);
        if (resolved && SAFE_FILE_NAME.test(resolved) && !pkgs.includes(resolved)) {
          this.log(`Resolved ${file} → ${resolved} (via search)`);
          installed += await this.installPackages([resolved]);
        }
      }
    }

    return installed > 0 ? pkgs : [];
  }

  /**
   * Map a missing filename to a TeX Live package name.
   * Handles dotted names like `tikzfill.image.sty`.
   */
  _fileToPackage (filename) {
    // 1. Exact match in the hardcoded map
    if (PACKAGE_MAP[filename]) return PACKAGE_MAP[filename];

    // 2. Strip the extension
    const stem = filename.replace(/\.(sty|cls|def|clo|fd|bst|cbx|bbx|lbx|cfg)$/, '');

    // 3. If the stem still has dots (e.g. tikzfill.image → tikzfill), try the
    //    first component — many TeX Live packages use dotted sub-file names.
    if (stem.includes('.')) {
      return stem.split('.')[0];
    }

    return stem;
  }

  /**
   * Ask tlmgr to search for the file in the repository.
   * Returns the owning package name, or null.
   */
  async _searchPackageForFile (filename) {
    try {
      const { stdout } = await this._runTlmgr([
        'search', '--file', '--global', filename
      ]);
      // Output lines like: "tcolorbox:\n\ttexmf-dist/tex/latex/tcolorbox/tcolorbox.sty"
      const m = stdout.match(/^(\S+):$/m);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  /** @private  Extract missing-file names from pdflatex output */
  _parseMissingFiles (log) {
    const files = new Set();
    const patterns = [
      /! LaTeX Error: File `([^']+\.\w+)' not found/g,
      /! I can't find file `([^']+)'/g,
      /`([^']+\.(?:sty|cls))' not found/gi,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(log)) !== null) {
        const name = m[1].trim();
        if (SAFE_FILE_NAME.test(name)) files.add(name);
      }
    }
    return [...files];
  }

  // ── Download ──────────────────────────────────────────────

  /** HTTPS GET following redirects; resolves with the response stream */
  _get (url, redirects = 0) {
    return new Promise((resolve, reject) => {
      if (!url.startsWith('https://')) return reject(new Error('Refusing a download that is not HTTPS'));
      if (redirects > 10) return reject(new Error('Too many redirects'));
      const req = https.get(url, { headers: { 'User-Agent': 'Soil-Editor/1.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(this._get(new URL(res.headers.location, url).href, redirects + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`download failed (HTTP ${res.statusCode})`));
        }
        resolve(res);
      });
      req.setTimeout(30_000, () => req.destroy(new Error('download timed out')));
      req.on('error', reject);
    });
  }

  /** Download to destPath, checking the SHA-256 when it is known */
  async _download ({ url, sha256 }, destPath, label) {
    const res      = await this._get(url);
    const total    = parseInt(res.headers['content-length'], 10) || 0;
    const hash     = crypto.createHash('sha256');
    let   received = 0;
    let   lastPct  = -1;
    const meter = new Transform({
      transform: (chunk, _enc, done) => {
        hash.update(chunk);
        received += chunk.length;
        const pct = total ? Math.floor((received / total) * 100) : -1;
        if (pct !== lastPct) {
          lastPct = pct;
          const mb = (n) => (n / 1048576).toFixed(1);
          this._emit('download', `${label}: ${mb(received)} / ${mb(total)} MB (${pct}%)`, pct);
        }
        done(null, chunk);
      }
    });
    try {
      await pipeline(res, meter, fs.createWriteStream(destPath));
      if (sha256 && hash.digest('hex') !== sha256.toLowerCase()) {
        throw new Error('the downloaded file is damaged (checksum mismatch)');
      }
    } catch (err) {
      fs.rmSync(destPath, { force: true });
      throw err;
    }
  }

  // ── Extraction ─────────────────────────────────────────────

  /**
   * Extract an archive so that its content ends up in destDir. Works in a
   * temporary folder first, so an interrupted setup never looks installed.
   */
  async _extract (archive, destDir) {
    const staging = destDir + '.partial';
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });

    const opts = { timeout: 1_200_000, windowsHide: true };
    const tar  = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    try {
      await execFileP(tar, ['-xf', archive, '-C', staging], opts);
    } catch (tarErr) {
      // Windows 10's tar cannot read 7-Zip archives; the file can unpack itself
      if (!archive.endsWith('.exe')) throw tarErr;
      await execFileP(archive, ['-y', `-o${staging}`], opts);
    }

    // TinyTeX has one root folder ("TinyTeX", or ".TinyTeX" on Linux); MinGit has none
    const entries = fs.readdirSync(staging);
    const content = entries.length === 1 ? path.join(staging, entries[0]) : staging;
    fs.rmSync(destDir, { recursive: true, force: true });
    await this._move(content, destDir);
    fs.rmSync(staging, { recursive: true, force: true });
  }

  /** Rename, retrying while antivirus software still holds the new files open */
  async _move (from, to) {
    for (let attempt = 1; ; attempt++) {
      try { return fs.renameSync(from, to); } catch (err) {
        if (attempt === 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
}

module.exports = { ToolManager, tinyTexFile };
