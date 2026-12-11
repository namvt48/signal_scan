import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = new URL('.', import.meta.url);
const [template, styles, license, bundle] = await Promise.all([
  readFile(new URL('exhibit.html', here), 'utf8'),
  readFile(new URL('style.css', here), 'utf8'),
  readFile(new URL('node_modules/three/LICENSE', here), 'utf8'),
  build({ absWorkingDir: fileURLToPath(here), entryPoints: ['ride.js'], bundle: true,
    minify: true, format: 'iife', target: 'es2020', legalComments: 'inline', write: false }),
]);
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = template.replace('/* EXHIBIT_STYLES */', () => styles)
  .replace('<!-- EXHIBIT_SCRIPT -->', () => `<!-- three.js\n${license}\n-->\n<script>${script}</script>`);
const out = new URL('../pelican-ride.html', here);
await writeFile(out, html);
console.log(`Built ${fileURLToPath(out)} (${Buffer.byteLength(html).toLocaleString('en-US')} bytes, no external assets)`);
