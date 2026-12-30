import ts from 'typescript-eslint';
const comments = {
  create(context) {
    return {
      Program() {
        for (const token of context.sourceCode.getAllComments()) {
          if (token.type === 'Line' && /^ @provenance (rule|verifies|verification|requirement|resolution): \S+$/.test(token.value)) { continue; }
          if (token.type === 'Shebang' && token.range[0] === 0 && token.value.startsWith('/usr/bin/env ')) { continue; }
          context.report({ loc: token.loc, message: 'Only Provenance annotations are allowed' });
        }
      },
    };
  },
};
export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/evidence/**', '**/test-results/**'] },
  {
    files: ['**/*.ts', '**/*.mts', '**/*.cts'],
    languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
    plugins: { '@typescript-eslint': ts.plugin },
    rules: {
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
    },
  },
  {
    linterOptions: { noInlineConfig: true },
    plugins: { mw: { rules: { 'no-non-provenance-comments': comments } } },
    rules: {
      'mw/no-non-provenance-comments': 'error',
      complexity: ['error', 12],
      'max-depth': ['error', 4],
      'no-nested-ternary': 'error',
    },
  },
];
