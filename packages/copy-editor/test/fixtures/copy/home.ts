const shared = 'Shared text';
const parts = { more: 'More' };

export const homeCopy = {
  title: 'Welcome home',
  greeting: 'Hello, {name}. You have {count} items.',
  padded: '  spaced  ',
  empty: '',
  retries: 3,
  enabled: true,
  nothing: null,
  tagline: (n: number) => `You have ${n} items`,
  summary: `Plain template`,
  dynamic: `Hi ${shared}`,
  joined: 'a' + 'b',
  ref: shared,
  member: parts.more,
  ...parts,
  steps: ['First', 'Second'],
  cards: [{ title: 'One' }, { title: 'Two' }],
  nested: { deep: 'Deep value' },
  'dot.key': 'Dotted',
  dot: { key: 'Nested' },
  get computed() {
    return 'Got';
  },
  // eslint-disable-next-line no-sparse-arrays
  holes: ['One', , 'Three'],
} as const;

export const skipped = { ignored: 'Not included' };
