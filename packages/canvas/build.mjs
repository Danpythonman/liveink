// Builds @liveink/canvas into dist/:
//   index.js / core.js / protocol.js  ESM for bundlers (dependencies external, shared chunks;
//                                     gifenc is bundled in: it is tiny and CommonJS under Node)
//   liveink.min.js                    standalone ESM bundle with everything, for <script type="module">
// The fill/erase worker is bundled first and inlined as a string (started from a Blob URL), so
// hosts never have to serve a separate worker file.
import { build } from 'esbuild';
import { rm } from 'node:fs/promises';

// (dist/types is written by tsc before this script runs.)
const target = ['es2020', 'safari15', 'chrome90', 'firefox90'];
const worker = await build({ entryPoints: ['src/core/fill-worker.ts'], bundle: true, format: 'iife', target, minify: true, write: false, logLevel: 'warning' });
const workerSource = worker.outputFiles[0].text;
const virtualWorker = {
  name: 'virtual-fill-worker',
  setup(b) {
    b.onResolve({ filter: /^virtual:fill-worker$/ }, (a) => ({ path: a.path, namespace: 'fill-worker' }));
    b.onLoad({ filter: /.*/, namespace: 'fill-worker' }, () => ({ contents: workerSource, loader: 'text' }));
  },
};
const common = { bundle: true, format: 'esm', target, sourcemap: true, logLevel: 'info', plugins: [virtualWorker] };
await build({
  ...common,
  entryPoints: { index: 'src/index.ts', core: 'src/core.ts', protocol: 'src/protocol.ts' },
  outdir: 'dist',
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  external: ['yjs', 'lib0', 'lib0/*', 'y-protocols', 'y-protocols/*', '@countertype/clipper2-ts'],
});
await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/liveink.min.js', minify: true, sourcemap: false, legalComments: 'eof' });
