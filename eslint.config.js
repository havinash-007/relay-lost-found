import js from '@eslint/js';
import globals from 'globals';

const browserFiles = ['app.js', 'firebase-client.js', 'motion-components.js'];

export default [
  { ignores: ['node_modules/', 'data/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module' },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-unused-vars': ['error', { caughtErrors: 'all' }],
      'no-nested-ternary': 'error',
      'object-shorthand': 'error',
      'prefer-template': 'off',
      curly: ['error', 'multi-line'],
      complexity: ['warn', 15],
      'max-depth': ['warn', 3],
      'max-lines-per-function': ['warn', { max: 60, skipBlankLines: true, skipComments: true }]
    }
  },
  { files: browserFiles, languageOptions: { globals: globals.browser } },
  { files: ['firebase-messaging-sw.js'], languageOptions: { globals: globals.serviceworker } },
  { files: ['*.js'], ignores: [...browserFiles, 'firebase-messaging-sw.js'], languageOptions: { globals: globals.node } }
];
