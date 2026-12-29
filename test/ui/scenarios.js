// Each scenario drives the real UI and throws if something is wrong.
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');

module.exports = {
  async startsOffline (page) {
    assert.equal(await page.run(() => typeof monaco), 'object');
    assert.doesNotMatch(await page.log(), /failed to load/i);
    assert.deepEqual(page.problems, []);
    await page.click('#btn-clone');
    assert.equal(await page.hidden('#clone-dialog'), false);
  },

  async imagesStayIntact (page, { dir, noMain }) {
    const png = path.join(dir, 'fig.png'), before = fs.readFileSync(png);
    await page.open(dir);
    await page.click('#file-tree li[data-path="fig.png"]');
    await page.sleep(1500);
    assert.deepEqual(fs.readFileSync(png), before, 'clicking an image must not change it');
    assert.match(await page.log(), /fig\.png is not a text file/);

    const bib = path.join(dir, 'latin.bib'), bibBefore = fs.readFileSync(bib);
    await page.click('#file-tree li[data-path="latin.bib"]');
    await page.sleep(1500);
    assert.deepEqual(fs.readFileSync(bib), bibBefore, 'opening a file must not change it');

    await page.open(noMain);
    await page.sleep(1500);
    assert.deepEqual(fs.readFileSync(path.join(noMain, 'a-figure.png')), before, 'opening a project must not change images');
    assert.match(await page.editor(), /thesis body/);
  },

  async switchingKeepsEdits (page, { dir, other }) {
    const read = (d, f) => fs.readFileSync(path.join(d, f), 'utf-8');
    await page.open(dir);
    await page.type('TYPED IN MAIN');
    await page.click('#file-tree li[data-path="other.tex"]');
    await page.sleep(500);
    assert.match(read(dir, 'main.tex'), /TYPED IN MAIN/);
    assert.equal(read(dir, 'other.tex'), 'other\n');

    // Same for switching project: late text must go to the project it came from
    await page.type('TYPED IN OTHER');
    await page.open(other);
    assert.match(read(dir, 'other.tex'), /TYPED IN OTHER/);
    assert.equal(read(other, 'main.tex'), 'second project\n');
    assert.equal(fs.existsSync(path.join(other, 'other.tex')), false);
  },

  async closingKeepsEdits (page, { dir }) {
    await page.open(dir);
    await page.type('LAST WORDS');
    const closed = new Promise(r => page.win.once('closed', r));
    page.app.once('will-quit', (e) => e.preventDefault());   // let this scenario finish
    page.win.close();
    await closed;
    assert.match(fs.readFileSync(path.join(dir, 'main.tex'), 'utf-8'), /LAST WORDS/);
  }
};
