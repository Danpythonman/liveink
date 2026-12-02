// Builds the demo page (examples/demo) into examples/dist, using the workspace's @liveink/canvas.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = here + 'dist';
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [here + 'demo/demo.ts'],
  outfile: out + '/demo.js',
  bundle: true,
  format: 'esm',
  target: ['es2020', 'safari15', 'chrome90', 'firefox90'],
  minify: true,
  sourcemap: true,
  logLevel: 'info',
});
await cp(here + 'demo/index.html', out + '/index.html');
await cp(here + 'demo/demo.css', out + '/demo.css');
