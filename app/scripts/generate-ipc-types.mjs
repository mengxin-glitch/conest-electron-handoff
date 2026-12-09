import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {generateStudioApiDts} from '../desktop/ipc/typegen.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(here, '..', 'desktop', 'ipc', 'studio-api.d.ts');
const checkOnly = process.argv.includes('--check');
const generated = generateStudioApiDts();

if (checkOnly) {
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  if (existing !== generated) {
    console.error('[ipc:types] app/desktop/ipc/studio-api.d.ts is out of sync. Run `npm run ipc:types`.');
    process.exit(1);
  }
  console.log('[ipc:types] app/desktop/ipc/studio-api.d.ts is up to date.');
} else {
  fs.writeFileSync(target, generated, 'utf8');
  console.log('[ipc:types] wrote', path.relative(path.resolve(here, '..'), target));
}
