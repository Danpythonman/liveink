// Bundles the web component and the demo page script with esbuild.
import { build } from 'esbuild';

const common = { bundle: true, format: 'esm', target: ['es2020', 'safari14'], sourcemap: true, logLevel: 'info' };
await build({ ...common, entryPoints: ['src/client/index.ts'], outfile: 'public/build/ink-canvas.js' });
await build({ ...common, entryPoints: ['src/demo/main.ts'], outfile: 'public/build/demo.js' });
