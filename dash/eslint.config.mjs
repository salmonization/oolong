import gts from 'gts';

export default [
  ...gts,
  {
    ignores: ['.wrangler/**', 'node_modules/**', 'public/**'],
  },
];
