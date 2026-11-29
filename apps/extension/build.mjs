import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('dist');
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'sidepanel'), { recursive: true });
fs.mkdirSync(path.join(distDir, 'icons'), { recursive: true });

const commonJsOptions = {
  bundle: true,
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  drop: ['debugger'],
  platform: 'browser',
  target: 'chrome116'
};

await Promise.all([
  build({
    ...commonJsOptions,
    entryPoints: ['src/background/service-worker.ts'],
    format: 'esm',
    outfile: path.join(distDir, 'background.js')
  }),
  build({
    ...commonJsOptions,
    entryPoints: ['src/content/content.ts'],
    format: 'iife',
    outfile: path.join(distDir, 'content.js')
  }),
  build({
    ...commonJsOptions,
    entryPoints: ['src/sidepanel/sidepanel.ts'],
    format: 'esm',
    outfile: path.join(distDir, 'sidepanel/sidepanel.js')
  }),
  build({
    ...commonJsOptions,
    entryPoints: ['src/oauth/oauth_callback.ts'],
    format: 'esm',
    outfile: path.join(distDir, 'oauth_callback.js')
  })
]);

fs.copyFileSync('manifest.json', path.join(distDir, 'manifest.json'));
fs.copyFileSync('src/sidepanel/sidepanel.html', path.join(distDir, 'sidepanel/sidepanel.html'));
fs.copyFileSync('src/sidepanel/sidepanel.css', path.join(distDir, 'sidepanel/sidepanel.css'));
fs.copyFileSync('src/oauth/oauth_callback.html', path.join(distDir, 'oauth_callback.html'));

for (const icon of ['icon-16.png', 'icon-48.png', 'icon-128.png', 'logo-light.png', 'logo-dark.png']) {
  fs.copyFileSync(path.join('icons', icon), path.join(distDir, 'icons', icon));
}

console.log('Extension build completed in apps/extension/dist');
