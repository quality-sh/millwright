module.exports = process.getBuiltinModule('node:module').createRequire(__filename)(require('node:fs').existsSync(__dirname + '/entry.js') ? './entry.js' : './entry.ts');
