import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createBackup, restoreBackup, recheckIsolatedWithdrawals} from '../../core/backup.mjs';
import {APP_VERSION, SCHEMA_VERSION} from '../../core/schema.mjs';

export function createRuntimeModelCommands({studio, dialog, window}) {
  return {
    snapshot: () => studio.snapshot(),
    'model.save': args => studio.saveModel(args),
    'model.list': args => studio.listModels(args),
    'model.template'(args) {
      const result = studio.db.useModelAsTemplate(args.roleId);
      studio.update();
      return result;
    },
    'model.requests': args => studio.db.modelRequests(args.roleId),
    'model.checkCredential': args => studio.checkCredential(args.roleId),
    'account.save': args => studio.saveAccount(args),
    'account.connect': args => studio.connect(args.id),
    'account.disconnect'(args) {
      studio.disconnect(args.id);
      return true;
    },
    'runtime.status': args => studio.runtimeStatus(args.roleId || null),
    'runtime.stop': args => studio.stopScope(args.scope),
    'runtime.resume': args => studio.resumeScope(args.scope),
    'runtime.budget': args => studio.saveBudget(args.policy),
    'runtime.review'(args) {
      const result = studio.db.runtime.review(args);
      studio.update();
      return result;
    },
    'runtime.retry'(args) {
      const result = studio.runner.retry(args);
      studio.update();
      return result;
    },
    'runtime.primary': args => studio.selectPrimary(args),
    'runtime.circuit.reset'(args) {
      const result = studio.db.runtime.resetCircuit(args.key);
      studio.update();
      return result;
    },
    'maintenance.status': () => ({
      appVersion: APP_VERSION,
      schemaVersion: SCHEMA_VERSION,
      recovery: studio.db.recoveryStatus(),
      integrity: studio.db.turnOrderStatus(),
      directory: studio.db.directory,
      turnRepair: studio.turnRepairs?.report() || null,
      withdrawals: studio.db.withdrawals?.status() || null,
    }),
    'maintenance.withdrawals.status': () => studio.db.withdrawals.status(),
    'maintenance.withdrawals.enable'() {
      try {
        return studio.db.withdrawals.enroll();
      } finally {
        studio.update();
      }
    },
    async 'maintenance.withdrawals.recheck'(_args, {guard}) {
      const cap = studio.db.withdrawals.replayCapability();
      if (!cap) throw Error('当前资料没有权威核对能力');
      const picked = await dialog.showOpenDialog(window, {
        title: '选择已恢复并关闭的隔离副本目录',
        properties: ['openDirectory'],
      });
      if (picked.canceled) return {cancelled: true};
      guard();
      return recheckIsolatedWithdrawals(picked.filePaths[0], cap);
    },
    'maintenance.turnRepair.status': () => studio.turnRepairs.report(),
    'maintenance.turnRepair.preview': () => studio.turnRepairs.preview(),
    async 'maintenance.turnRepair.apply'(args, {guard}) {
      studio.turnRepairs.currentPreview(args.id, args.reviewHash);
      const picked = await dialog.showOpenDialog(window, {
        title: '选择修正前备份的位置（会创建新目录）',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled) return {cancelled: true};
      guard();
      const destination = path.join(picked.filePaths[0], '共栖顺序修正前-' + randomUUID());
      return studio.turnRepairs.apply({id: args.id, reviewHash: args.reviewHash, backupDestination: destination});
    },
    async 'maintenance.backup'() {
      const picked = await dialog.showOpenDialog(window, {
        title: '选择备份存放位置（会创建一个新目录）',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled) return {cancelled: true};
      const name = '共栖备份-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 6);
      const saved = await createBackup(studio.db.directory, path.join(picked.filePaths[0], name));
      return {
        directory: saved.directory,
        backupId: saved.manifest.backupId,
        tables: saved.manifest.tables,
        externalAttachments: saved.manifest.attachments.filter(a => a.status !== 'local').length,
      };
    },
    async 'maintenance.restore'(_args, {guard}) {
      const picked = await dialog.showOpenDialog(window, {
        title: '选择备份目录中的 manifest.json',
        properties: ['openFile'],
        filters: [{name: '备份清单', extensions: ['json']}],
      });
      if (picked.canceled) return {cancelled: true};
      if (path.basename(picked.filePaths[0]) !== 'manifest.json') {
        throw new Error('请选择备份目录中的 manifest.json');
      }
      guard();
      const location = await dialog.showOpenDialog(window, {
        title: '选择恢复副本存放位置（不会覆盖当前资料）',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (location.canceled) return {cancelled: true};
      guard();
      const name = '共栖恢复-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 6);
      const saved = await restoreBackup(
        path.dirname(picked.filePaths[0]),
        path.join(location.filePaths[0], name, 'library'),
        {withdrawalAuthority: studio.db.withdrawals?.safeReplayCapability() || null}
      );
      return {
        directory: saved.directory,
        changes: saved.report.changes,
        verified: Object.values(saved.report.comparison).every(x => x.equal),
        isolated: true,
        withdrawals: saved.report.withdrawals,
      };
    },
  };
}
