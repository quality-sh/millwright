import ts from 'typescript-eslint';
export default [
  {
    files: ['**/*.ts'],
    languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
    plugins: { '@typescript-eslint': ts.plugin },
    rules: {
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
    },
  },
  {
    rules: {
      complexity: ['error', 12],
      'max-depth': ['error', 4],
      'no-nested-ternary': 'error',
      curly: ['error', 'all'],
    },
  },
];
