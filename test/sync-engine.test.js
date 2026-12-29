const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const { setup } = require('./git-repos');

const MARKERS = /^<{7} [\s\S]*^={7}$[\s\S]*^>{7} /m;

describe('sync', { concurrency: 6 }, () => {
  it('pushes for a user who never configured Git', async () => {
    const { A, onOverleaf } = setup();
    A.edit('line 3', 'mine');
    assert.deepEqual(await A.engine({ getIdentity: () => ({ name: 'Ana', email: 'ana@example.invalid' }) }).commitAndPush(), { ok: true });
    assert.match(onOverleaf('main.tex'), /mine/);
    assert.equal(A.git('log', '-1', '--format=%an <%ae>'), 'Ana <ana@example.invalid>');
  });

  it('pushes commits made offline, even with nothing new to commit', async () => {
    const { A, onOverleaf } = setup();
    A.edit('line 3', 'offline');
    assert.equal((await A.engine().commitLocally()).ok, true);
    assert.deepEqual(await A.engine().hasUnpushedCommits(), { unpushed: true, count: 1 });
    assert.deepEqual(await A.engine().commitAndPush(), { ok: true });
    assert.match(onOverleaf('main.tex'), /offline/);
    assert.equal((await A.engine().commitAndPush()).nothingToCommit, true);
  });

  it('combines edits to different lines', async () => {
    const { A, B, onOverleaf } = setup();
    B.edit('line 2', 'from B');
    await B.engine().commitAndPush();
    A.edit('line 17', 'from A');
    assert.deepEqual(await A.engine().commitAndPush(), { ok: true });
    assert.match(onOverleaf('main.tex'), /from B[\s\S]*from A/);
  });

  it('retries when Overleaf changes during the push', async () => {
    const { A, B, onOverleaf } = setup();
    A.edit('line 17', 'from A');
    const engine = A.engine(), integrate = engine._integrate.bind(engine);
    let raced = false;
    engine._integrate = async (...args) => {
      const result = await integrate(...args);
      if (!raced) { raced = true; B.edit('line 2', 'from B'); await B.engine().commitAndPush(); }
      return result;
    };
    assert.deepEqual(await engine.commitAndPush(), { ok: true });
    assert.match(onOverleaf('main.tex'), /from B[\s\S]*from A/);
  });

  it('reports a conflict on push, never pushes markers, and finishes once resolved', async () => {
    const { A, B, onOverleaf } = setup();
    B.edit('line 5', 'from B');
    await B.engine().commitAndPush();
    A.edit('line 5', 'from A');
    const result = await A.engine().commitAndPush();
    assert.equal(result.conflict, true);
    assert.deepEqual(result.files, ['main.tex']);
    assert.match(A.read('main.tex'), MARKERS);

    // Trying again, going offline or pulling must not get past the markers
    assert.equal((await A.engine().commitAndPush()).conflict, true);
    assert.equal((await A.engine().commitLocally()).conflict, true);
    assert.equal((await A.engine().pull()).conflict, true);
    assert.doesNotMatch(onOverleaf('main.tex'), /<{7}/);

    A.write('main.tex', A.read('main.tex').replace(/<{7}[\s\S]*>{7}.*\n/, 'from A and B\n'));
    // Resolved while offline; Overleaf moves on before the push
    assert.equal((await A.engine({}, false).commitAndPush()).offline, true);
    B.edit('line 18', 'later from B');
    await B.engine().commitAndPush();
    assert.deepEqual(await A.engine().commitAndPush(), { ok: true });
    assert.match(onOverleaf('main.tex'), /from A and B[\s\S]*later from B/);
  });

  it('pull keeps uncommitted work uncommitted', async () => {
    const { A, B } = setup();
    B.edit('line 2', 'from B');
    await B.engine().commitAndPush();
    A.edit('line 17', 'from A');
    A.write('notes.tex', 'new file');
    assert.deepEqual(await A.engine().pull(), { ok: true });
    assert.match(A.read('main.tex'), /from B[\s\S]*from A/);
    assert.equal(A.read('notes.tex'), 'new file');
    assert.deepEqual((await A.engine().getChangedFiles()).map(f => `${f.status} ${f.path}`).sort(), ['modified main.tex', 'new notes.tex']);
  });

  it('pull reports a conflict and loses nothing', async () => {
    const { A, B } = setup();
    B.edit('line 5', 'from B');
    await B.engine().commitAndPush();
    A.edit('line 5', 'committed by A');
    await A.engine().commitLocally();
    A.edit('line 17', 'not committed');
    A.write('notes.tex', 'new file');
    const result = await A.engine().pull();
    assert.equal(result.conflict, true);
    const text = A.read('main.tex');
    for (const part of [MARKERS, /from B/, /committed by A/, /not committed/]) assert.match(text, part);
    assert.equal(A.read('notes.tex'), 'new file');
    assert.equal(A.git('stash', 'list'), '');
  });

  it('a failed pull leaves the files as they were', async () => {
    const { A } = setup();
    A.edit('line 5', 'not committed');
    A.git('remote', 'set-url', 'origin', path.join(A.dir, 'nowhere.git'));
    assert.equal((await A.engine().pull()).ok, false);
    assert.match(A.read('main.tex'), /not committed/);
    assert.equal(A.git('log', '-1', '--format=%s'), 'start');
  });

  it('never syncs build output, but does sync real data and figures', async () => {
    const { A, overleafFiles } = setup();
    for (const ext of ['aux', 'log', 'pdf', 'out', 'synctex.gz', 'bbl']) A.write(`main.${ext}`, ext);
    A.write('chapters/one.tex', 'x');
    A.write('chapters/one.aux', 'x');
    A.write('results.log', 'data');
    A.write('figure.pdf', 'figure');
    const engine = A.engine();
    await engine.prepare();
    assert.deepEqual(await engine.commitAndPush(), { ok: true });
    assert.deepEqual(overleafFiles(), ['chapters/one.tex', 'figure.pdf', 'main.tex', 'results.log']);
  });

  it('removes build output that older versions pushed, without conflicts', async () => {
    const { A, B, overleafFiles } = setup();
    const compile = (pc, n) => { for (const ext of ['aux', 'log', 'pdf']) pc.write(`main.${ext}`, `${ext} ${n}`); };
    compile(B, 1);
    B.write('theirs.aux', 'added on purpose');
    B.git('add', 'main.aux', 'main.log', 'main.pdf');
    B.git('commit', '-m', 'Soil sync 2026-03-03');
    B.git('add', '.');
    B.git('commit', '-m', 'Add external aux');
    B.git('push');

    compile(A, 2);                       // same names, never pulled: ignored on disk
    A.edit('line 3', 'from A');
    const engine = A.engine();
    await engine.prepare();
    assert.deepEqual(await engine.commitAndPush(), { ok: true });
    await engine.commitAndPush();

    compile(B, 3);                       // B still runs the old version
    B.git('commit', '-am', 'Soil sync 2026-03-04');
    assert.deepEqual(await B.engine().commitAndPush(), { ok: true });
    assert.deepEqual(overleafFiles(), ['main.tex', 'theirs.aux']);
  });

  it('refreshes for source files only, wherever the project lives', async () => {
    const { A } = setup();
    const dir = path.join(A.dir, '..', '.hidden', 'project');
    fs.cpSync(A.dir, dir, { recursive: true });
    const { SyncEngine } = require('../src/sync-engine');
    const engine = new SyncEngine(dir, () => {});
    engine._checkNetwork = async () => true;
    const seen = [];
    engine.setNotifyCallback(f => seen.push(path.basename(f)));
    engine.start();
    await new Promise(r => engine.watcher.on('ready', r));
    for (const f of ['main.tex', 'main.aux', 'main.log', 'main.pdf', 'results.log']) fs.writeFileSync(path.join(dir, f), 'x');
    await new Promise(r => setTimeout(r, 2500));
    engine.stop();
    assert.deepEqual(seen.sort(), ['main.tex', 'results.log']);
  });
});
