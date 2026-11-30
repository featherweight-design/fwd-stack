/* global document */
// Browser entry for the fixture host app. Dev-only: bundled by fixture.mjs, never shipped.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { CopyEditorProvider } from '../src/client/index.ts';
import '../src/client/theme.css';

// Invented strings for the fixture host. A real host fills these from its own copy.
const strings = {
  edit: 'Edit copy',
  save: 'Save edit',
  cancel: 'Cancel',
  submit: 'Open pull request',
  stale: 'Out of date: {key}',
  rateLimited: 'Too many sends. Wait {n} seconds.',
  readOnly: 'Read only',
  waiting: 'Waiting for the pull request',
  opened: 'Pull request opened',
  failed: 'No pull request opened',
  trayTitle: 'Pending edits ({n})',
  empty: 'No pending edits',
  editing: 'Editing copy',
  hint: 'Pick a line of text',
  done: 'Done',
  close: 'Close',
  remove: 'Remove edit',
  clear: 'Clear all',
  current: 'Current',
  draft: 'New text',
  submitting: 'Sending',
  notReady: 'Not ready yet',
  unsaved: 'Edits are not saved in this browser',
  sendAnyway: 'Send anyway',
  rejected: 'A rule refused this edit',
  timeout: 'Still waiting. Check the repository.',
  missing: 'Missing',
  extra: 'Unknown',
  discardAsk: 'Discard changes?',
  keepEditing: 'Keep editing',
  discard: 'Discard',
  clearAsk: 'Clear every edit?',
  loadFailed: 'The editor did not load',
  retry: 'Retry',
};

const App = () =>
  h(
    CopyEditorProvider,
    {
      strings,
      basePath: '/api/copy-editor',
      storageKey: 'fixture:copy-edits:v1',
    },
    h(
      'header',
      { 'data-copy-editor-exempt': '', id: 'host-nav' },
      h('a', { href: '#menu' }, 'Host menu'),
    ),
    h(
      'main',
      { id: 'page' },
      h('h1', { id: 'title' }, 'Plan your week'),
      h('p', { id: 'greeting' }, 'Welcome back, Sam!'),
      h('p', { id: 'support' }, 'Support hours differ by region'),
      h(
        'p',
        { id: 'body' },
        'A long line of text that wraps on a narrow screen so the layout has to hold up without scrolling sideways.',
      ),
      h('a', { id: 'link', href: '#navigated' }, 'Review the list'),
    ),
  );

createRoot(document.getElementById('root')).render(h(App));
