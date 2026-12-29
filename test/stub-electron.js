// Lets main-process modules run under plain Node: require('electron') → { app }
const Module = require('module');
module.exports = (userData) => {
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'electron' ? { app: { getPath: () => userData } } : load.call(this, request, ...rest);
  };
};
