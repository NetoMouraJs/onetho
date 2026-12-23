import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import simpleImportSort from 'eslint-plugin-simple-import-sort'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      'dist',
      'node_modules',
      'src-tauri',
      'src-tauri/target*/**',
      '.alethe/**',
      '.codex-worktrees/**',
      '.cache/**',
      'graphify-out',
      'scripts',
      'tests',
      '*.config.js',
      '*.config.ts',
      'vite.config.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Plugin examples are plain scripts that run in the webview and reach Alethe via window.alethe.
    files: ['docs/examples/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
      'simple-import-sort': simpleImportSort,
    },
    rules: {
      // Terminal app: regexes match ANSI/control sequences (, …) on purpose,
      // so the rule is only a false positive here.
      'no-control-regex': 'off',
      // Hooks: the hard rule stays an error (a real bug), dependencies stay a warning.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // Deterministic import/export order (autofix).
      'simple-import-sort/imports': 'warn',
      'simple-import-sort/exports': 'warn',
      // Type strictness: warn for now (the `any`s are part of the store migration).
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      // All backend IPC goes through a lib wrapper (tauri.ts / spotify.ts), never a raw invoke()
      // in a component, store or hook (project convention).
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@tauri-apps/api/core',
              importNames: ['invoke'],
              message: 'Use the functions in lib/tauri.ts instead of a raw invoke().',
            },
          ],
        },
      ],
      // The dialog plugin makes the global confirm() async, so `if (confirm(...))` never asks.
      'no-restricted-globals': [
        'error',
        {
          name: 'confirm',
          message:
            'Use confirmAction() from lib/dialog.ts: in the app this returns a promise, always truthy.',
        },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'window',
          property: 'confirm',
          message:
            'Use confirmAction() from lib/dialog.ts: in the app this returns a promise, always truthy.',
        },
      ],
    },
  },
  {
    // The one place that may fall back to the browser's own confirm(), outside Tauri.
    files: ['src/lib/dialog.ts'],
    rules: { 'no-restricted-properties': 'off' },
  },
  {
    // IPC wrappers: the only files allowed to call invoke() directly.
    files: ['src/lib/tauri/**', 'src/lib/spotify.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    // mockIPC smoke tests exercise the raw Tauri invoke API on purpose.
    files: ['src/test/**/*.smoke.test.{ts,tsx}'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    // Tests: relax rules that get in the way of setup and mocks.
    files: ['**/*.test.{ts,tsx}'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  prettier,
)
