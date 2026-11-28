import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('dist');
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'sidepanel'), { recursive: true });
fs.mkdirSync(path.join(distDir, 'icons'), { recursive: true });

await Promise.all([
  build({
    entryPoints: ['src/background/service-worker.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
    outfile: path.join(distDir, 'background.js')
  }),
  build({
    entryPoints: ['src/content/content.ts'],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome116',
    outfile: path.join(distDir, 'content.js')
  }),
  build({
    entryPoints: ['src/sidepanel/sidepanel.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
    outfile: path.join(distDir, 'sidepanel/sidepanel.js')
  })
]);

fs.copyFileSync('manifest.json', path.join(distDir, 'manifest.json'));
fs.copyFileSync('src/sidepanel/sidepanel.html', path.join(distDir, 'sidepanel/sidepanel.html'));
fs.copyFileSync('src/sidepanel/sidepanel.css', path.join(distDir, 'sidepanel/sidepanel.css'));

for (const icon of ['icon-16.png', 'icon-48.png', 'icon-128.png']) {
  fs.copyFileSync(path.join('icons', icon), path.join(distDir, 'icons', icon));
}

console.log('Extension build completed in apps/extension/dist');
