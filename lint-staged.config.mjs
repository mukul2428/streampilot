export default {
  '*.{ts,tsx,js,mjs,cjs,json,md,yml,yaml}': 'prettier --write',
  'services/ai/**/*.py': (files) => [
    `uv --directory services/ai run ruff check --fix ${files.join(' ')}`,
    `uv --directory services/ai run ruff format ${files.join(' ')}`,
  ],
};
