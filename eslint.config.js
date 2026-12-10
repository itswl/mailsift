// ESLint flat config. Baseline is typescript-eslint's recommended set
// (syntax-aware, not type-checked) over src/ and web/; the "lint" script
// lints those two trees. Existing findings are reported, not fixed here.
//
// The project compiles on TypeScript 6 (not 7): typescript-eslint refuses
// TS 7 outright, and nothing here needs a TS 7-only feature. Moving back to
// 7 waits for typescript-eslint to support it.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  ...tseslint.configs.recommended,
  {
    // `_`-prefixed names are deliberate omissions (a destructured field
    // picked out to be left out, an unused callback argument).
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', {
        varsIgnorePattern: '^_',
        argsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      }],
    },
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
  },
  {
    files: ['web/**/*.ts', 'web/**/*.tsx'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
  },
);
