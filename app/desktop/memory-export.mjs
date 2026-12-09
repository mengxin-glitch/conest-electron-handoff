import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
export function writeMemoryExport(library, filename, data) {
  if (path.extname(filename).toLowerCase() !== '.json') throw new Error('请选择JSON导出文件');
  const directory = fs.realpathSync(path.dirname(filename)),
    output = path.join(directory, path.basename(filename)),
    relative = path.relative(fs.realpathSync(library), output);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
    throw new Error('请把导出保存到正在使用的资料目录以外');
  const temporary = path.join(directory, '.cohabit-export-' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), {flag: 'wx', mode: 0o600});
    fs.renameSync(temporary, output);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {}
    throw error;
  }
  return output;
}
