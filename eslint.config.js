import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'vendor/**', '.wrangler/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: [
      'eslint.config.js',
      'server.js',
      'vite.config.js',
      'scripts/**/*.js',
      'tests/**/*.mjs',
      'demos/_frame/wrap.js',
      'demos/**/handler.js',
      'demos/islands-html/shell.js',
      'demos/islands-html/rss.js',
      'demos/islands-html/github.js',
      'demos/islands-html/projects.js',
    ],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
];
