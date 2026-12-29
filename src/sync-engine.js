// ─────────────────────────────────────────────────────────────
//  Soil — Synchronization Engine
//  chokidar (file watcher) + simple-git + semaphore locking
//
//  Rules every operation follows:
//   • the user's work is committed before anything touches the files;
//   • a conflict is always reported, and is never pushed;
//   • build output never leaves this computer.
// ─────────────────────────────────────────────────────────────
const chokidar = require('chokidar');
const fs       = require('fs');
const path     = require('path');
const dns      = require('dns');
const { promisify } = require('util');
const { createGit, parseGitUrl, isAuthError } = require('./git');

const dnsResolve = promisify(dns.resolve);

const NETWORK_CHECK_HOST = 'git.overleaf.com';
const NETWORK_POLL_MS    = 10000;  // check connectivity every 10 s
const PUSH_ATTEMPTS      = 3;      // Overleaf may change while we are pushing

// ── Build output ─────────────────────────────────────────────
// Written next to any .tex file, and never anything else:
const BUILD_ANYWHERE = ['aux', 'fls', 'fdb_latexmk', 'synctex.gz', 'synctex(busy)'];
// Written with the name of the compiled document. Elsewhere these extensions can
// be real data (results.log, data.out…), so they are only ignored for that name.
const BUILD_BY_NAME  = ['log', 'out', 'toc', 'lof', 'lot', 'bbl', 'blg', 'bcf', 'run.xml',
                        'nav', 'snm', 'vrb', 'idx', 'glo'];
// Prefix of every commit message Soil writes
const COMMIT_PREFIX  = 'Soil ';
const FALLBACK_NAME  = 'Soil user';
const FALLBACK_EMAIL = 'soil@localhost';

const stem          = (texPath) => texPath.replace(/\.tex$/i, '');
const escapePattern = (text)    => text.replace(/[\\*?[\]!#\s]/g, '\\$&');
const isBuildFile   = (file)    => BUILD_ANYWHERE.some(ext => file.toLowerCase().endsWith('.' + ext));

class SyncEngine {
  /**
   * @param {string}   projectDir – absolute path to the git repo
   * @param {Function} log        – (msg, level) logger forwarded to renderer
   * @param {object}   [opts]
   * @param {string}   [opts.gitBinary]    – path to a custom git binary (bundled MinGit)
   * @param {Function} [opts.getToken]     – () => Overleaf Git token or null
   * @param {Function} [opts.onTokenFound] – (token) called for a token found in an old clone's URL
   * @param {Function} [opts.getIdentity]  – () => { name, email } of the signed-in user
   * @param {Function} [opts.getMainTex]   – () => main .tex file, relative to the project
   * @param {string}   [opts.host]         – Git server the token belongs to
   */
  constructor (projectDir, log, opts = {}) {
    this.dir     = projectDir;
    this.opts    = opts;
    this.git     = createGit({ baseDir: projectDir, binary: opts.gitBinary });
    this.log     = log || (() => {});
    this.watcher = null;
    this._onNotify   = null;   // callback when files change (gutter refresh)
    this._onNetwork  = null;   // callback when online status changes
    this._networkTimer = null;
    this._excluded   = null;   // patterns already in .git/info/exclude

    // ── Semaphore ──
    this._syncing = false;

    // ── Last known status ──
    this._lastStatus = {
      active : false,
      syncing: false,
      online : null,
      lastSync : null,
      error  : null
    };
  }

  /** Register a callback for file-change notifications */
  setNotifyCallback (cb) { this._onNotify = cb; }

  /** Register a callback for network-status changes: cb(online: boolean) */
  setNetworkCallback (cb) { this._onNetwork = cb; }

  // ── Public API ──────────────────────────────────────────────

  /** Start the file watcher */
  start () {
    if (this.watcher) return;

    this._lastStatus.active = true;

    this.watcher = chokidar.watch(this.dir, {
      ignored: (file) => this._isIgnored(file),
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500 }
    });

    const onChange = (evtPath) => {
      this.log(`File changed: ${path.relative(this.dir, evtPath)}`);
      if (this._onNotify) this._onNotify(evtPath);
    };

    this.watcher
      .on('change', onChange)
      .on('add',    onChange)
      .on('unlink', onChange);

    this.log('File watcher initialised');

    // Start continuous network monitoring
    this._startNetworkMonitor();
  }

  /** Stop watcher & clean timers */
  stop () {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this._networkTimer) {
      clearInterval(this._networkTimer);
      this._networkTimer = null;
    }
    this._lastStatus.active = false;
    this.log('Sync engine stopped');
  }

  /** Return summary object for the renderer */
  getStatus () {
    return { ...this._lastStatus };
  }

  /** One-time work when a project opens: tidy up what older versions left behind */
  async prepare () {
    try {
      await this._removeTokenFromRemote();
      await this._exclude(BUILD_ANYWHERE.map(ext => `*.${ext}`));
      const mainTex = this._mainTex();
      if (mainTex) await this.excludeBuildOutput(mainTex, { pdf: true });
      await this._untrackBuildOutput();
    } catch (err) {
      this.log(`Could not prepare the repository: ${err.message}`, 'warn');
    }
  }

  /**
   * Keep the files a compile of `texPath` creates out of Git.
   * The PDF is only excluded for the main document: a standalone figure's PDF may
   * be something co-authors need.
   */
  async excludeBuildOutput (texPath, { pdf = false } = {}) {
    const name = '/' + escapePattern(stem(texPath));
    const exts = pdf ? [...BUILD_BY_NAME, 'pdf'] : BUILD_BY_NAME;
    await this._exclude([...exts.map(ext => `${name}.${ext}`), `${name}-blx.bib`]);
  }

  // ── Git query methods ──────────────────────────────────────

  /** List files that differ from the last commit */
  async getChangedFiles () {
    try {
      if (!this._syncing) await this._untrackBuildOutput();
      const status = await this.git.status();
      return status.files.map(f => ({
        path  : f.path,
        status: f.working_dir === '?' || f.index === 'A' ? 'new'
              : f.working_dir === 'D' || f.index === 'D' ? 'deleted'
              : 'modified'
      }));
    } catch { return []; }
  }

  /** Return diff hunks for one file (working-tree vs HEAD) */
  async getFileDiff (relPath) {
    try {
      const raw = await this.git.diff(['--unified=0', 'HEAD', '--', relPath]);
      return this._parseHunks(raw);
    } catch { return []; }   // untracked or no HEAD yet
  }

  /** Check if local branch is ahead of remote (has unpushed commits) */
  async hasUnpushedCommits () {
    try {
      const upstream = await this._upstream();
      const count = upstream ? await this._count(`${upstream}..HEAD`) : 0;
      return { unpushed: count > 0, count };
    } catch { return { unpushed: false, count: 0 }; }
  }

  // ── Commit / Push / Pull ───────────────────────────────────

  /** Stage+commit locally only (no network, no push) */
  commitLocally () {
    return this._exclusive(async () => {
      const committed = await this._commitAll('offline commit');
      if (!committed) return { ok: true, nothingToCommit: true };
      this.log(`Committed ${committed} file(s) locally`);
      return { ok: true, committed };
    });
  }

  /** Commit everything, bring in remote changes, push */
  commitAndPush () {
    return this._exclusive(async () => {
      const committed = await this._commitAll('sync');
      if (committed) this.log(`Committed ${committed} file(s)`);

      if (!await this._goOnline()) {
        this.log('Offline — committed locally', 'warn');
        return { ok: true, offline: true };
      }

      const git = await this._networkGit();
      for (let attempt = 1; ; attempt++) {
        const upstream = await this._integrate(git);
        // Also covers commits from an offline session or an earlier failed push
        if (upstream && await this._count(`${upstream}..HEAD`) === 0) {
          this.log('Nothing to push');
          return { ok: true, nothingToCommit: true };
        }
        try {
          this.log('Pushing to remote…');
          await git.push();
          break;
        } catch (err) {
          const remoteMoved = /rejected|fetch first|non-fast-forward/i.test(err.message);
          if (!remoteMoved || attempt === PUSH_ATTEMPTS) throw err;
          this.log('The project changed on Overleaf meanwhile — trying again…');
        }
      }
      this.log('Push complete ✓');
      this._lastStatus.lastSync = new Date().toISOString();
      return { ok: true };
    });
  }

  /** Bring in remote changes, leaving uncommitted work uncommitted */
  pull () {
    return this._exclusive(async () => {
      await this._assertNoConflicts();
      if (!await this._goOnline()) return { ok: false, error: 'Offline — cannot pull' };
      if (this._mergeInProgress()) await this._commitAll('merge');

      const git = await this._networkGit();
      this.log('Pulling from remote…');
      await git.fetch();

      // Park uncommitted work in a temporary commit so it can never get lost
      const parked = `${COMMIT_PREFIX}local changes ${new Date().toISOString()}`;
      const dirty  = await this._commitAll(null, parked);
      let conflict = false;
      try {
        await this._integrate(git, { fetch: false });
      } catch (err) {
        conflict = err instanceof ConflictError;
        throw err;
      } finally {
        if (dirty && !conflict) await this._unpark(parked);
      }
      this.log('Pull complete ✓');
      return { ok: true };
    });
  }

  /** Backward-compat alias */
  async syncNow () { return this.commitAndPush(); }

  // ── Internal: running operations ───────────────────────────

  /** Run one sync operation at a time and turn failures into result objects */
  async _exclusive (operation) {
    if (this._syncing) return { ok: false, error: 'Sync already in progress' };
    this._syncing = true;
    this._lastStatus.syncing = true;
    this._lastStatus.error   = null;
    try {
      return await operation();
    } catch (err) {
      if (err instanceof ConflictError) {
        this.log(err.message, 'warn');
        this._lastStatus.error = err.message;
        return { ok: false, conflict: true, files: err.files, keptLocal: err.keptLocal, error: err.message };
      }
      if (err instanceof TokenError || isAuthError(err)) {
        this.log('Overleaf needs a valid Git token', 'warn');
        return { ok: false, error: 'TOKEN_REQUIRED' };
      }
      this.log(`Sync error: ${err.message}`, 'error');
      this._lastStatus.error = err.message;
      return { ok: false, error: err.message };
    } finally {
      this._syncing = false;
      this._lastStatus.syncing = false;
    }
  }

  async _goOnline () {
    const online = await this._checkNetwork();
    this._lastStatus.online = online;
    return online;
  }

  /** Git instance carrying the current Overleaf token */
  async _networkGit () {
    const token = this.opts.getToken?.() || null;
    const { isOverleaf } = parseGitUrl(await this._remoteUrl());
    if (isOverleaf && !token) throw new TokenError();
    return createGit({ baseDir: this.dir, binary: this.opts.gitBinary, token, host: this.opts.host });
  }

  // ── Internal: committing ───────────────────────────────────

  /**
   * Commit every change. Refuses while conflict markers are left in the files.
   * @returns {Promise<number>} number of files committed
   */
  async _commitAll (kind, message = `${COMMIT_PREFIX}${kind} ${new Date().toISOString()}`) {
    await this._assertNoConflicts();
    await this._untrackBuildOutput();
    await this.git.add('.');
    const status = await this.git.status();
    if (status.files.length === 0 && !this._mergeInProgress()) return 0;
    await this._ensureIdentity();
    await this.git.commit(message);
    return Math.max(status.files.length, 1);
  }

  /** Undo the temporary commit made by pull(), keeping the files as they are */
  async _unpark (message) {
    const subject = (await this.git.raw(['log', '-1', '--format=%s'])).trim();
    if (subject === message) await this.git.raw(['reset', '--mixed', '--quiet', 'HEAD~1']);
  }

  /** Git refuses to commit without a name and email, and new users have neither set */
  async _ensureIdentity () {
    const id     = this.opts.getIdentity?.() || {};
    const wanted = { 'user.name': id.name || FALLBACK_NAME, 'user.email': id.email || FALLBACK_EMAIL };
    for (const [key, value] of Object.entries(wanted)) {
      const current = (await this.git.raw(['config', '--get', key]).catch(() => '')).trim();
      const isPlaceholder = current === FALLBACK_NAME || current === FALLBACK_EMAIL;
      if (!current || (isPlaceholder && current !== value)) {
        await this.git.raw(['config', '--local', key, value]);
      }
    }
  }

  // ── Internal: merging remote changes ───────────────────────

  /**
   * Bring remote changes into the local branch; the working tree must be clean.
   * Rebases for a linear history. If that conflicts, merges instead and leaves
   * both versions marked in the files for the user to resolve.
   * @returns {Promise<string|null>} upstream branch name
   */
  async _integrate (git, { fetch = true } = {}) {
    if (fetch) await git.fetch();
    const upstream = await this._upstream();
    if (!upstream || await this._count(`HEAD..${upstream}`) === 0) return upstream;

    await this._ensureIdentity();
    // Rebasing over a merge would bring back conflicts the user already resolved
    const hasMerges = await this._count(`${upstream}..HEAD`, '--merges') > 0;
    if (!hasMerges) {
      const failure = await this.git.raw(['rebase', upstream]).then(() => null, err => err);
      if (!failure && !this._rebaseInProgress()) return upstream;
      if (this._rebaseInProgress()) await this.git.raw(['rebase', '--abort']);
      else throw failure;
    }

    const failure = await this.git
      .raw(['merge', '--no-edit', '-m', `${COMMIT_PREFIX}merge with Overleaf`, upstream])
      .then(() => null, err => err);
    let { conflicted } = await this.git.status();
    if (!conflicted.length) {
      if (failure) throw failure;
      return upstream;
    }
    // Nobody can resolve a conflict in build output, and it shouldn't be there anyway
    const output = await this._syncedBuildOutput(['HEAD', upstream]);
    const drop   = conflicted.filter(f => output.includes(f));
    if (drop.length) {
      await this.git.raw(['rm', '--cached', '--quiet', '--', ...drop]);
      conflicted = conflicted.filter(f => !drop.includes(f));
    }
    if (conflicted.length) throw this._conflictError(conflicted);
    await this.git.commit(`${COMMIT_PREFIX}merge with Overleaf`);
    return upstream;
  }

  /** Throw if a merge left conflict markers the user has not dealt with yet */
  async _assertNoConflicts () {
    const { conflicted } = await this.git.status();
    const files = conflicted.filter(f => this._hasMarkers(f));
    if (files.length) throw this._conflictError(files);
  }

  _conflictError (conflicted) {
    const files     = conflicted.filter(f => this._hasMarkers(f));
    const keptLocal = conflicted.filter(f => !files.includes(f));   // images etc. can't be marked
    return new ConflictError(files, keptLocal);
  }

  _hasMarkers (file) {
    try {
      return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(this.dir, file), 'latin1'));
    } catch { return false; }   // deleted on one side
  }

  _gitPath (name) { return fs.existsSync(path.join(this.dir, '.git', name)); }
  _mergeInProgress ()  { return this._gitPath('MERGE_HEAD'); }
  _rebaseInProgress () { return this._gitPath('rebase-merge') || this._gitPath('rebase-apply'); }

  async _hasCommits () {
    return !!(await this.git.raw(['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')).trim();
  }

  async _upstream () {
    return (await this.git.raw(['rev-parse', '--abbrev-ref', '@{u}']).catch(() => '')).trim() || null;
  }

  async _count (range, ...flags) {
    return parseInt(await this.git.raw(['rev-list', '--count', ...flags, range]), 10) || 0;
  }

  // ── Internal: remote URL ───────────────────────────────────

  async _remoteUrl () {
    return (await this.git.raw(['config', '--get', 'remote.origin.url']).catch(() => '')).trim();
  }

  /** Older versions stored the token in the clone's URL, in plain text */
  async _removeTokenFromRemote () {
    const current = await this._remoteUrl();
    const { url, token, isOverleaf } = parseGitUrl(current);
    if (!isOverleaf || url === current.replace(/\/$/, '')) return;
    if (token && !this.opts.getToken?.()) this.opts.onTokenFound?.(token);
    await this.git.raw(['remote', 'set-url', 'origin', url]);
    this.log('Removed the Git token from this project\'s settings');
  }

  // ── Internal: build output ─────────────────────────────────

  _mainTex () {
    try { return this.opts.getMainTex?.() || null; } catch { return null; }
  }

  /** Add patterns to .git/info/exclude — like .gitignore, but private to this clone */
  async _exclude (patterns) {
    const file = path.join(this.dir, '.git', 'info', 'exclude');
    if (!this._excluded) {
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
      this._excluded = new Set(text.split(/\r?\n/));
    }
    const missing = patterns.filter(p => !this._excluded.has(p));
    if (!missing.length) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `\n# Build output (added by Soil)\n${missing.join('\n')}\n`);
    missing.forEach(p => this._excluded.add(p));
  }

  /**
   * Tracked build output that an older version of Soil committed. Files somebody
   * else added are left out: they were put there on purpose.
   */
  async _syncedBuildOutput (branches = ['HEAD']) {
    const tracked = [...new Set((await this.git.raw(['ls-files', '-z'])).split('\0').filter(Boolean))];
    const stems   = tracked.filter(f => /\.tex$/i.test(f)).map(stem);
    const byName  = new Set(stems.flatMap(s => BUILD_BY_NAME.map(ext => `${s}.${ext}`)));
    const mainTex = this._mainTex();
    if (mainTex) byName.add(`${stem(mainTex)}.pdf`);

    const ours = [];
    for (const file of tracked.filter(f => isBuildFile(f) || byName.has(f))) {
      const addedBy = await this.git.raw(['log', '-1', '--diff-filter=A', '--format=%s', ...branches, '--', file]);
      if (addedBy.startsWith(COMMIT_PREFIX)) ours.push(file);
    }
    return ours;
  }

  /**
   * Stop tracking that build output (the files stay on disk). While it was synced,
   * every sync between two computers ended in a conflict.
   */
  async _untrackBuildOutput () {
    if (!await this._hasCommits()) return;
    const ours = await this._syncedBuildOutput();
    if (!ours.length) return;
    await this._exclude(ours.map(f => '/' + escapePattern(f)));
    await this.git.raw(['rm', '--cached', '--quiet', '--', ...ours]);
    this.log(`No longer syncing build output: ${ours.join(', ')}`);
  }

  /** Paths the watcher skips: hidden folders, node_modules and build output */
  _isIgnored (file) {
    const parts = path.relative(this.dir, file).split(path.sep);
    if (parts[0] === '' || parts[0] === '..') return false;   // the project folder itself
    if (parts.some(p => p.startsWith('.') || p === 'node_modules')) return true;
    const name = parts[parts.length - 1];
    if (isBuildFile(name) || /\.pdf$/i.test(name)) return true;
    const ext = BUILD_BY_NAME.find(e => name.toLowerCase().endsWith('.' + e));
    return !!ext && fs.existsSync(file.slice(0, -ext.length) + 'tex');
  }

  // ── Internal helpers ───────────────────────────────────────

  /** Parse @@ hunks from `git diff --unified=0` output */
  _parseHunks (diffOutput) {
    const hunks = [];
    const re = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/g;
    let m;
    while ((m = re.exec(diffOutput)) !== null) {
      const oldCount = m[2] !== undefined ? parseInt(m[2]) : 1;
      const newStart = parseInt(m[3]);
      const newCount = m[4] !== undefined ? parseInt(m[4]) : 1;

      if (newCount === 0) {
        hunks.push({ startLine: newStart, endLine: newStart, type: 'deleted' });
      } else if (oldCount === 0) {
        hunks.push({ startLine: newStart, endLine: newStart + newCount - 1, type: 'added' });
      } else {
        hunks.push({ startLine: newStart, endLine: newStart + newCount - 1, type: 'modified' });
      }
    }
    return hunks;
  }

  /** Quick DNS probe to determine connectivity */
  async _checkNetwork () {
    try {
      await dnsResolve(NETWORK_CHECK_HOST);
      return true;
    } catch { return false; }
  }

  /** Continuous background network polling */
  _startNetworkMonitor () {
    if (this._networkTimer) return;
    // Do an immediate check
    this._pollNetwork();
    this._networkTimer = setInterval(() => this._pollNetwork(), NETWORK_POLL_MS);
  }

  async _pollNetwork () {
    const nowOnline = await this._checkNetwork();
    const wasOnline = this._lastStatus.online;
    this._lastStatus.online = nowOnline;
    if (wasOnline !== null && nowOnline !== wasOnline && this._onNetwork) {
      this._onNetwork(nowOnline);
    }
  }
}

class TokenError extends Error {}

class ConflictError extends Error {
  constructor (files, keptLocal) {
    const parts = [];
    if (files.length)     parts.push(`You and a co-author changed the same lines in ${files.join(', ')}`);
    if (keptLocal.length) parts.push(`Both sides changed ${keptLocal.join(', ')} — check that the version on this computer is the right one`);
    super(parts.join('. '));
    this.files     = files;
    this.keptLocal = keptLocal;
  }
}

module.exports = { SyncEngine };
