// Unit tests run the same TS modules as Vite without writing build artifacts.
const ts = require('typescript');
const fs = require('node:fs');
require.extensions['.ts'] = (mod, file) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  mod._compile(outputText, file);
};
