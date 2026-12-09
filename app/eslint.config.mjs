import globals from 'globals';

const baseRules = {
  'no-undef': 'error',
  'no-unused-vars': [
    'error',
    {
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_',
      ignoreRestSiblings: true,
    },
  ],
  'no-unreachable': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-constant-condition': ['warn', {checkLoops: false}],
  'no-redeclare': 'error',
  'no-var': 'error',
  eqeqeq: ['warn', 'smart'],
};

export default [
  {
    ignores: ['node_modules/**', 'test/fixtures/**'],
  },
  {
    files: [
      'core/**/*.mjs',
      'desktop/**/*.mjs',
      'local-ipc/**/*.mjs',
      'plugins/**/*.mjs',
      'scripts/**/*.mjs',
      'trial/*.mjs',
    ],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: baseRules,
  },
  {
    files: ['desktop/**/*.cjs', 'trial/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: {
        ...globals.node,
      },
    },
    rules: baseRules,
  },
  {
    files: ['ui/**/*.js', 'ui/**/*.mjs', 'trial/ui/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.browser,
      },
    },
    rules: baseRules,
  },
];
