// ─────────────────────────────────────────────────────────────
//  Soil — LaTeX Compiler (pdflatex via child_process)
//  Uses ToolManager for bundled TinyTeX + auto-package install.
// ─────────────────────────────────────────────────────────────
const { execFile } = require('child_process');
const path = require('path');
const fs   = require('fs');

const MAX_INSTALL_ROUNDS = 5;       // safety cap

class LatexCompiler {
  /**
   * @param {string}  projectDir  – absolute path to the project
   * @param {Function} log        – (msg, level) logger
   * @param {import('./tool-manager').ToolManager} toolManager
   */
  constructor (projectDir, log, toolManager) {
    this.dir    = projectDir;
    this.log    = log || (() => {});
    this.tools  = toolManager;
    this._proc  = null;
    this._runId = 0;                      // only the latest compile may continue
    this._last  = Promise.resolve();      // compiles run one after another
  }

  /** Resolve a TeX binary inside the bundled TinyTeX */
  _bin (name) {
    const ext = process.platform === 'win32' ? '.exe' : '';
    return path.join(this.tools.texBinDir, `${name}${ext}`);
  }

  /**
   * Compile a .tex file (path relative to the project). Missing packages are
   * installed and the compile retried. A newer call cancels this one, which then
   * resolves with `cancelled: true`.
   *
   * `ok` means that this run produced a PDF; there may still be `errors`.
   */
  compile (mainTex = 'main.tex') {
    const id = ++this._runId;
    if (this._proc) {
      this.log('Compilation already running — starting over', 'warn');
      this._proc.kill();
    }
    this._last = this._last
      .then(() => this._compile(mainTex, () => id !== this._runId))
      .catch(err => ({ ok: false, error: err.message, errors: [], warnings: [] }));
    return this._last;
  }

  async _compile (mainTex, cancelled) {
    let result;
    // Loop: install missing packages → retry, until no new packages are found
    for (let round = 0; round <= MAX_INSTALL_ROUNDS; round++) {
      if (cancelled()) return { ok: false, cancelled: true };
      result = await this._doCompile(mainTex, cancelled);
      if (result.ok || result.cancelled || round === MAX_INSTALL_ROUNDS) break;

      const installed = await this.tools.autoInstallFromLog(result.log);
      if (installed.length === 0) break;   // nothing new to install
      this.log(`Installed ${installed.length} package(s) — retrying compilation…`);
    }
    return result;
  }

  /** Run one program; never rejects */
  _run (bin, args, cwd) {
    // Without these, TeX wraps log lines at 79 characters and breaks file names
    const env = { ...process.env, PATH: this.tools.toolPATH,
                  max_print_line: '1000', error_line: '254', half_error_line: '238' };
    return new Promise((resolve) => {
      this._proc = execFile(bin, args, { cwd, env, timeout: 120_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          this._proc = null;
          resolve({ err, output: (stdout || '') + '\n' + (stderr || '') });
        });
    });
  }

  /** @private  Run the actual pdflatex passes */
  async _doCompile (mainTex, cancelled) {
    // Like Overleaf, compile inside the folder of the main document
    const cwd      = path.join(this.dir, path.dirname(mainTex));
    const file     = path.basename(mainTex);
    const job      = file.replace(/\.tex$/i, '');
    const pdf      = path.join(cwd, `${job}.pdf`);
    const pdflatex = this._bin('pdflatex');
    const args     = ['-interaction=nonstopmode', '-file-line-error', '-synctex=1', file];
    const read     = (ext) => { try { return fs.readFileSync(path.join(cwd, job + ext), 'utf8'); } catch { return ''; } };

    // A PDF left over from an earlier compile must not count as success
    const stamp  = () => { try { const s = fs.statSync(pdf); return `${s.mtimeMs}/${s.size}`; } catch { return null; } };
    const before = stamp();

    // --- Pass 1 ---
    this.log(`Compiling: pdflatex ${args.join(' ')}`);
    let pass = await this._run(pdflatex, args, cwd);
    if (cancelled()) return { ok: false, cancelled: true };

    if (stamp() === before) {
      const issues  = this._parseLogIssues(pass.output, mainTex);
      const message = pass.err?.killed ? 'Compilation took longer than two minutes and was stopped'
                    : issues.errors[0]?.message || pass.err?.message.split('\n')[0] || 'No PDF was generated';
      this.log(`Compilation failed: ${message}`, 'error');
      return { ok: false, log: pass.output, error: message, ...issues };
    }

    // Check if bibtex is needed (look for \citation or \bibdata in .aux)
    if (/\\(citation|bibdata)/.test(read('.aux'))) {
      this.log('Running bibtex…');
      await this._run(this._bin('bibtex'), [job], cwd);
      if (cancelled()) return { ok: false, cancelled: true };
    }

    // --- Pass 2, and 3 if LaTeX asks for it ---
    for (let n = 2; n <= 3; n++) {
      if (n === 3 && !/rerun/i.test(read('.log'))) break;
      this.log(`Pass ${n}…`);
      pass = await this._run(pdflatex, args, cwd);
      if (cancelled()) return { ok: false, cancelled: true };
    }

    // Only the last pass counts: earlier ones repeat errors and complain about
    // references that are resolved by then
    const issues = this._parseLogIssues(pass.output, mainTex);
    this.log(issues.errors.length ? 'Compilation finished with errors' : 'Compilation succeeded ✓');
    return { ok: true, pdf, log: pass.output, ...issues };
  }

  /**
   * Parse pdflatex output for errors and warnings with line numbers.
   * File names are returned relative to the project.
   * @returns {{ errors: Array<{file,line,message}>, warnings: Array<{file,line,message}> }}
   */
  _parseLogIssues (logText, mainTex) {
    const errors   = [];
    const warnings = [];
    const lines    = (logText || '').split(/\r?\n/);
    const inProject = (name) => {
      const full = path.resolve(this.dir, path.dirname(mainTex), name);
      const rel  = path.relative(this.dir, full).replace(/\\/g, '/');
      return rel.startsWith('../') || path.isAbsolute(rel) ? path.basename(name) : rel;
    };

    lines.forEach((line, i) => {
      // -file-line-error format: "./main.tex:12: Undefined control sequence."
      const err = line.match(/^((?:[A-Za-z]:)?[^:]*\.\w+):(\d+): (.+)$/);
      if (err) {
        let message = err[3].trim();
        if (/^Undefined control sequence/.test(message)) {
          // TeX shows the source up to the unknown command: "l.12 \notacommand"
          const source = lines.slice(i + 1, i + 6).find(l => /^l\.\d+ /.test(l));
          const name   = source?.match(/(\\(?:[A-Za-z@]+|.))\s*$/)?.[1];
          if (name) message = `Undefined control sequence ${name}`;
        }
        errors.push({ file: inProject(err[1]), line: parseInt(err[2], 10), message });
        return;
      }

      // Some errors, like a missing package, have no file and line
      const bare = line.match(/^! (.+)$/);
      if (bare) {
        errors.push({ file: mainTex, line: null, message: bare[1].trim() });
        return;
      }

      // LaTeX Warning: ... on input line N.
      const warn = line.match(/^LaTeX Warning: (.+?)(?: on input line (\d+))?\.?\s*$/);
      if (warn) {
        warnings.push({ file: mainTex, line: warn[2] ? parseInt(warn[2], 10) : null, message: warn[1].trim() });
        return;
      }

      // Underfull / Overfull box warnings
      const box = line.match(/^((?:Under|Over)full \\[hv]box .+?) (?:in paragraph |in alignment |detected )?at lines? (\d+)/);
      if (box) warnings.push({ file: mainTex, line: parseInt(box[2], 10), message: box[1].trim() });
    });

    // The closing "Fatal error" line only repeats that there was an error
    const useful = errors.filter(e => !/^\s*==> Fatal error|^Emergency stop/.test(e.message));
    return { errors: useful.length ? useful : errors, warnings };
  }

  /** Stop any running compilation */
  dispose () {
    this._runId++;
    if (this._proc) this._proc.kill();
  }
}

module.exports = { LatexCompiler };
