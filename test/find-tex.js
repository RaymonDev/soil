// Folder of a real pdflatex for the tests that need one: SOIL_TEST_TEX, or the PATH
const fs   = require('fs');
const path = require('path');
const exe  = process.platform === 'win32' ? 'pdflatex.exe' : 'pdflatex';
module.exports = [process.env.SOIL_TEST_TEX, ...(process.env.PATH || '').split(path.delimiter)]
  .find(dir => dir && fs.existsSync(path.join(dir, exe))) || null;
