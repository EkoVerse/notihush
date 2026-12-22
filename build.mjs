import { build } from 'esbuild';

const shared = {
  bundle: true, platform: 'node', target: 'node22', format: 'esm', legalComments: 'inline',
  // The yaml package is written in the older module style and needs "require".
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};
await build({
  bundle: true, minify: true, format: 'esm', target: 'es2022',
  entryPoints: ['web/client/landing.ts', 'web/client/app.ts'], outdir: 'web/public/js',
});
await build({ ...shared, entryPoints: ['src/action-bin.ts'], outfile: 'dist/action.mjs' });
await build({
  ...shared, entryPoints: ['src/bin.ts'], outfile: 'dist/cli.mjs',
  banner: { js: `#!/usr/bin/env node\n${shared.banner.js}` },
});
