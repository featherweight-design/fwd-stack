import * as logic from './plugins/fwd/skills/test-checklist/logic.mjs';
import node from '@fwd-stack/eslint-config/node';

export default [
  { ignores: ['**/node_modules/**'] },
  ...node,
  // The plugin's scripts are CLIs: printing to stdout is their output.
  { files: ['plugins/**/*.mjs'], rules: { 'no-console': 'off' } },
  // The page template runs in a browser as a classic script. logic.mjs is inlined before it, so
  // every export of logic.mjs is a readonly global there. The `globals` package is a dependency of
  // the shared config only, so the browser names are listed here.
  {
    files: ['plugins/**/template/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: Object.fromEntries(
        [
          ...Object.keys(logic),
          ...[
            'document',
            'window',
            'navigator',
            'localStorage',
            'sessionStorage',
            'console',
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'requestAnimationFrame',
            'cancelAnimationFrame',
            'getComputedStyle',
            'IntersectionObserver',
            'ResizeObserver',
            'MutationObserver',
            'Blob',
            'URL',
            'Event',
            'CustomEvent',
            'Node',
            'HTMLElement',
            'location',
            'history',
            'fetch',
          ],
        ].map((n) => [n, 'readonly']),
      ),
    },
  },
];
