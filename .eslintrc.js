/**
 * ESLint config.
 *
 * ESLint is for correctness; formatting (quotes, semicolons, trailing commas,
 * spacing, line length) is owned by Prettier (.prettierrc, `npm run format:check`).
 * Stylistic ESLint rules were removed so the two tools never disagree.
 *
 * Severity policy:
 *  - correctness rules (eslint:recommended, @typescript-eslint/recommended,
 *    no-unused-vars, prefer-const, no-var, ...) are errors and fail CI.
 *  - "code shape" heuristics (complexity, max-depth) and `any` usage are
 *    warnings: they are useful signals but not bugs.
 */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: {
    node: true,
    es2020: true
  },
  parserOptions: {
    ecmaVersion: 2020,
    sourceType: 'module'
  },
  ignorePatterns: [
    'node_modules/',
    'dist/',
    'build/',
    'target/',
    'playwright-report/',
    'test-results/',
    // napi-rs generated bindings
    'packages/rust-core/index.js',
    'packages/rust-core/index.d.ts'
  ],
  rules: {
    'prefer-const': 'error',
    'no-var': 'error',
    'prefer-arrow-callback': 'error',
    'no-nested-ternary': 'error',
    'no-else-return': 'error',

    '@typescript-eslint/no-unused-vars': [
      'error',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
    ],
    '@typescript-eslint/explicit-function-return-type': 'off',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/no-non-null-assertion': 'warn',

    // Code-shape heuristics: signal, not failure.
    'max-depth': ['warn', 3],
    complexity: ['warn', 10]
  },
  overrides: [
    {
      files: ['**/*.test.ts', '**/*.spec.ts', '**/__tests__/**/*.ts', 'examples/*/e2e/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-non-null-assertion': 'off'
      }
    },
    {
      // Eval runner and graders: Node scripts that also pass callbacks to the browser.
      files: ['evals/**/*.mjs'],
      env: { browser: true, node: true, es2022: true },
      parserOptions: { ecmaVersion: 2022 }
    },
    {
      // Reference solutions read untyped LiveView state, like the apps agents write.
      files: ['evals/**/*.ts'],
      rules: { '@typescript-eslint/no-explicit-any': 'off' }
    }
  ]
};
