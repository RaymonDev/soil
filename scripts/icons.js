// Renders the app icons from assets/icon.svg and assets/icon-small.svg.
// Run with: npm run icons
const { app, BrowserWindow } = require('electron');
const fs   = require('fs');
const path = require('path');

const assets = path.join(__dirname, '..', 'assets');
const SMALL  = 32;   // up to this size the simplified drawing is used
const sizes  = [16, 20, 24, 32, 40, 48, 64, 128, 256];

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');

  /** Draw an SVG file; `scale` leaves a transparent margin around it */
  async function draw (file, size, scale = 1) {
    const svg = fs.readFileSync(path.join(assets, file), 'utf-8').replace('<svg ', `<svg width="${size}" height="${size}" `);
    const { png, rgba } = await win.webContents.executeJavaScript(`(async () => {
      const img = new Image();
      img.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}';
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${size};
      const ctx = canvas.getContext('2d'), side = ${size * scale}, margin = (${size} - side) / 2;
      ctx.drawImage(img, margin, margin, side, side);
      return { png: canvas.toDataURL('image/png').split(',')[1], rgba: ${size} <= 64 ? [...ctx.getImageData(0, 0, ${size}, ${size}).data] : null };
    })()`);
    return { size, png: Buffer.from(png, 'base64'), rgba };
  }

  const images = [];
  for (const size of sizes) images.push(await draw(size <= SMALL ? 'icon-small.svg' : 'icon.svg', size));
  fs.writeFileSync(path.join(assets, 'icon.ico'), ico(images));
  fs.writeFileSync(path.join(assets, 'icon.png'), (await draw('icon.svg', 1024)).png);
  // macOS icons sit on an 824 px square inside the 1024 px canvas
  fs.writeFileSync(path.join(assets, 'icon-mac.png'), (await draw('icon.svg', 1024, 824 / 1024)).png);
  app.quit();
}).catch((err) => { console.error(err); app.exit(1); });

/** Windows icon file. Small sizes are bitmaps, which every installer tool can read. */
function ico (images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  const bodies = images.map(({ size, png, rgba }, i) => {
    const body = rgba ? bitmap(size, rgba) : png;
    const at = 6 + 16 * i;
    header.writeUInt8(size % 256, at);
    header.writeUInt8(size % 256, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(body.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += body.length;
    return body;
  });
  return Buffer.concat([header, ...bodies]);
}

function bitmap (size, rgba) {
  const maskRow = Math.ceil(size / 32) * 4;
  const out = Buffer.alloc(40 + size * size * 4 + maskRow * size);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(size, 4);
  out.writeInt32LE(size * 2, 8);   // colour rows plus mask rows
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4, to = 40 + ((size - 1 - y) * size + x) * 4;
      out[to] = rgba[from + 2]; out[to + 1] = rgba[from + 1]; out[to + 2] = rgba[from]; out[to + 3] = rgba[from + 3];
      if (rgba[from + 3] === 0) out[40 + size * size * 4 + (size - 1 - y) * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}
