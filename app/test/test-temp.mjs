import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function canonicalTmpDir() {
  const raw = os.tmpdir();
  try {
    return fs.realpathSync.native(raw);
  } catch {
    return raw;
  }
}

function removeSilently(dir) {
  try {
    fs.rmSync(dir, {recursive: true, force: true});
  } catch {
    // Ignore transient Windows handle release delays on temp cleanup.
  }
}

export function makeTestTempDir(prefix = 'conest-test-') {
  const dir = fs.mkdtempSync(path.join(canonicalTmpDir(), prefix));
  process.once('exit', () => removeSilently(dir));
  return dir;
}
