// Shared strict TypeScript rules, plus Next.js and React hooks rules.
// eslint-config-next is not used: its React/a11y/import plugins do not support ESLint 10 yet.
import nextPlugin from '@next/eslint-plugin-next';
import base from '@streampilot/config/eslint';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';

export default defineConfig(
  globalIgnores(['next-env.d.ts', '.next/**']),
  base,
  nextPlugin.configs['core-web-vitals'],
  reactHooks.configs.flat['recommended-latest'],
  {
    rules: {
      // Server actions and event handlers are routinely async in React 19.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
    },
  },
);
