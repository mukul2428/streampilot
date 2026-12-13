// Bundle the handler and its dependencies into one file, then zip it for Lambda.
// The zip is what docker/localstack/deploy-lambdas.sh deploys to LocalStack.
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/handler.ts'],
  outfile: 'dist/bundle/index.js',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  sourcemap: false,
  logLevel: 'warning',
});

rmSync('dist/on-upload.zip', { force: true });
execFileSync('zip', ['-q', '-j', 'dist/on-upload.zip', 'dist/bundle/index.js']);
console.log('dist/on-upload.zip');
