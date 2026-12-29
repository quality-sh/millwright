import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import ts from 'typescript-eslint';
import architecture from './eslint-rules/architecture/index.mjs';
import effect from './eslint-rules/effect/index.mjs';

const packages = 'packages/{millwright,millwright-effect}';
const typed = {
  parser: ts.parser,
  parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
};

export default defineConfig(
  {
    files: [`${packages}/src/**/*.{ts,mts}`],
    extends: [js.configs.recommended, ts.configs.recommendedTypeChecked],
    languageOptions: typed,
    linterOptions: { noInlineConfig: true },
    plugins: { architecture },
    rules: {
      complexity: ['error', { max: 12 }],
      'max-depth': ['error', 4],
      'no-nested-ternary': 'error',
      curly: ['error', 'all'],
      'architecture/no-double-assertion-through-unknown': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    files: ['packages/millwright-effect/src/**/*.ts'],
    plugins: { effect },
    rules: {
      'architecture/no-unknown-effect-channels': 'error',
      'effect/no-direct-throw-in-gen': 'error',
      'effect/no-sync-schema-decode-in-gen': 'error',
      'effect/no-throwing-operation-in-sync': 'error',
      'effect/require-promise-rejection-handler': 'error',
    },
  },
  {
    files: [`${packages}/test/**/*.ts`],
    languageOptions: typed,
    plugins: { architecture },
    rules: { 'architecture/no-test-contract-replacements': 'error' },
  },
);
