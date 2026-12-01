import node from '@fwd-stack/eslint-config/node';

export default [
  { ignores: ['**/node_modules/**'] },
  ...node,
  // The plugin's scripts are CLIs: printing to stdout is their output.
  { files: ['plugins/**/*.mjs'], rules: { 'no-console': 'off' } },
  // The page template runs in a browser as a classic script (logic.mjs is inlined before it).
  {
    files: ['plugins/**/template/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: Object.fromEntries(
        [
          'document',
          'window',
          'localStorage',
          'setTimeout',
          'clearTimeout',
        ].map((n) => [n, 'readonly']),
      ),
    },
  },
];
