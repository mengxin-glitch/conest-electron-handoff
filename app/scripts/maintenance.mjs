import path from 'node:path';
import '../core/features/index.mjs';
import {inspectDatabase, APP_VERSION} from '../core/schema.mjs';
import {createBackup, restoreBackup, verifyBackup, migrateWithBackup} from '../core/backup.mjs';
const [command, ...args] = process.argv.slice(2);
try {
  let result;
  if (command === 'inspect' && args.length === 1)
    result = {appVersion: APP_VERSION, ...inspectDatabase(path.join(path.resolve(args[0]), 'life.sqlite'))};
  else if (command === 'backup' && args.length === 2) {
    const r = await createBackup(args[0], args[1]);
    result = {
      directory: r.directory,
      backupId: r.manifest.backupId,
      schemaVersion: r.manifest.schemaVersion,
      tables: r.manifest.tables,
      attachmentStates: r.manifest.attachments.map(a => ({id: a.id, status: a.status})),
    };
  } else if (command === 'verify' && args.length === 1) {
    const r = verifyBackup(args[0]);
    result = {
      valid: true,
      backupId: r.manifest.backupId,
      schemaVersion: r.manifest.schemaVersion,
      tables: r.manifest.tables,
    };
  } else if (command === 'restore' && args.length === 2) {
    const r = await restoreBackup(args[0], args[1]);
    result = {directory: r.directory, report: r.report};
  } else if (command === 'migrate' && args.length === 2) result = await migrateWithBackup(args[0], args[1]);
  else
    throw new Error(
      '用法：node scripts/maintenance.mjs inspect <资料目录> | backup <资料目录> <新备份目录> | verify <备份目录> | restore <备份目录> <新资料目录> | migrate <资料目录> <新迁移前备份目录>'
    );
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        code: e.code || 'OPERATION_FAILED',
        message: e.message,
        partialDirectory: e.partialDirectory || null,
        destinationPublished: e.destinationPublished || false,
      },
      null,
      2
    )
  );
  process.exitCode = 1;
}
