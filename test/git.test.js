const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const http   = require('http');
const path   = require('path');
const { spawn } = require('child_process');
const { setup, git, home } = require('./git-repos');
const { createGit, parseGitUrl, isAuthError } = require('../src/git');

/** Password-protected Git server, like git.overleaf.com */
async function serve (repo, token) {
  const expected = 'Basic ' + Buffer.from(`git:${token}`).toString('base64');
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      return res.end();
    }
    const url = new URL(req.url, 'http://x');
    const cgi = spawn('git', ['http-backend'], { env: { ...process.env,
      GIT_PROJECT_ROOT: path.dirname(repo), GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, REMOTE_USER: 'git',
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '', GIT_PROTOCOL: req.headers['git-protocol'] || '' } });
    req.pipe(cgi.stdin);
    const out = [];
    cgi.stdout.on('data', d => out.push(d));
    cgi.on('close', () => {
      const all = Buffer.concat(out), end = all.indexOf('\r\n\r\n');
      let status = 200;
      for (const line of all.subarray(0, end).toString().split('\r\n')) {
        const [key, value] = line.split(/: (.*)/);
        if (key === 'Status') status = parseInt(value, 10); else res.setHeader(key, value);
      }
      res.writeHead(status);
      res.end(all.subarray(end + 4));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('the token logs in without being written to the clone', { timeout: 40000 }, async () => {
  const { remote } = setup();
  const server = await serve(remote, 'olp_secret');
  try {
    const dest = path.join(home, 'token clone');
    const url  = `${server.url}/overleaf.git`;
    await createGit({ token: 'olp_secret', host: server.url }).clone(url, dest);
    assert.ok(fs.existsSync(path.join(dest, 'main.tex')));
    const config = fs.readFileSync(path.join(dest, '.git', 'config'), 'utf-8');
    assert.doesNotMatch(config, /olp_secret|Basic|extraheader/i);

    await assert.rejects(createGit({ token: 'expired', host: server.url }).clone(url, path.join(home, 'no')), isAuthError);
    // The token belongs to one server and is not offered to any other
    await assert.rejects(createGit({ token: 'olp_secret' }).clone(url, path.join(home, 'no2')), isAuthError);
  } finally { server.close(); }
});

test('tokens in the URL of older clones are moved out', async () => {
  const { A } = setup();
  A.git('remote', 'set-url', 'origin', 'https://git:olp_old@git.overleaf.com/abc123');
  let found = null;
  await A.engine({ onTokenFound: t => { found = t; } }).prepare();
  assert.equal(found, 'olp_old');
  assert.equal(A.git('config', '--get', 'remote.origin.url'), 'https://git.overleaf.com/abc123');
  assert.equal((await A.engine().commitAndPush()).error, 'TOKEN_REQUIRED');
});

test('a Git path with spaces and accents works', { skip: process.platform !== 'win32' }, () => {
  for (const user of ['Jane Doe', 'José']) {
    assert.doesNotThrow(() => createGit({ baseDir: home, binary: `C:\\Users\\${user}\\AppData\\Roaming\\soil\\tools\\git\\cmd\\git.exe` }));
  }
});

test('Git URLs are understood however they are pasted', () => {
  const clean = 'https://git.overleaf.com/abc123';
  for (const text of [clean, 'https://git@git.overleaf.com/abc123', ' git clone https://git@git.overleaf.com/abc123 thesis', clean + '/']) {
    assert.deepEqual(parseGitUrl(text), { url: clean, token: null, isOverleaf: true });
  }
  assert.equal(parseGitUrl('https://git:tok@git.overleaf.com/abc123').token, 'tok');
  assert.equal(parseGitUrl('https://git.overleaf.com.evil.example/abc').isOverleaf, false);
  assert.equal(parseGitUrl('git@github.com:a/b.git').url, 'git@github.com:a/b.git');
});
