import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  withdrawalHash as hash,
  withdrawalError as error,
  normalizeWithdrawalOperation,
  normalizeWithdrawalEffects,
  withdrawalEffectsFromEntries,
} from './withdrawal-schema.mjs';

const MAX_LEDGER_BYTES = 64 * 1024 * 1024,
  MAX_WITNESS_BYTES = 4 * 1024 * 1024;
const ledgerSchema = `CREATE TABLE anchor(id INTEGER PRIMARY KEY CHECK(id=1),metadata_json TEXT NOT NULL,metadata_hash TEXT NOT NULL);
CREATE TABLE entries(sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK(sequence>0 AND sequence<=9007199254740991),operation_id TEXT UNIQUE NOT NULL,operation_json TEXT NOT NULL,operation_hash TEXT NOT NULL,created INTEGER NOT NULL,previous_hash TEXT NOT NULL,entry_hash TEXT NOT NULL);
CREATE TRIGGER anchor_no_replace BEFORE INSERT ON anchor WHEN EXISTS(SELECT 1 FROM anchor) BEGIN SELECT RAISE(ABORT,'anchor exists');END;
CREATE TRIGGER anchor_no_update BEFORE UPDATE ON anchor BEGIN SELECT RAISE(ABORT,'anchor immutable');END;
CREATE TRIGGER anchor_no_delete BEFORE DELETE ON anchor BEGIN SELECT RAISE(ABORT,'anchor immutable');END;
CREATE TRIGGER entries_no_replace BEFORE INSERT ON entries WHEN EXISTS(SELECT 1 FROM entries WHERE operation_id=NEW.operation_id OR sequence=NEW.sequence) BEGIN SELECT RAISE(ABORT,'entry exists');END;
CREATE TRIGGER entries_no_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT,'entry immutable');END;
CREATE TRIGGER entries_no_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT,'entry immutable');END;`;
const signature = db =>
  db
    .prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
    .all()
    .map(r => ({type: r.type, name: r.name, sql: r.sql?.replace(/\s+/g, ' ').trim()}));
let expectedSignature;
function validateLedgerSchema(db) {
  if (!expectedSignature) {
    const temp = new DatabaseSync(':memory:');
    try {
      temp.exec(ledgerSchema);
      expectedSignature = signature(temp);
    } finally {
      temp.close();
    }
  }
  if (JSON.stringify(signature(db)) !== JSON.stringify(expectedSignature))
    throw error('WITHDRAWAL_SCHEMA', '独立记录结构无法核对');
}
export const withdrawalPaths = directory => ({
  root: directory + '.withdrawal-ledger',
  witness: directory + '.withdrawal-head.sqlite',
  file: path.join(directory + '.withdrawal-ledger', 'ledger.sqlite'),
});
const exists = p => {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
};
export function withdrawalFileIdentity(file, {directory = false, links = 1n} = {}) {
  const s = fs.lstatSync(file, {bigint: true});
  if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== links))
    throw error('WITHDRAWAL_PATH', '独立记录或资料位置包含链接、替换或不支持的文件类型');
  if (s.ino === 0n) throw error('WITHDRAWAL_PATH', '当前文件系统不能核对文件身份');
  return String(s.dev) + ':' + String(s.ino);
}
function directoryIdentity(dir) {
  const id = withdrawalFileIdentity(dir, {directory: true});
  if (fs.realpathSync(dir) !== dir) throw error('WITHDRAWAL_PATH', '资料或独立记录目录发生路径跳转');
  return id;
}
export const enrollmentSetting = 'withdrawals.requiredEnrollment';

export function requireWithdrawalEnrollment(db, directory) {
  const identity = db.prepare("SELECT value FROM settings WHERE key='p1b.libraryIdentity'").get();
  const request = {
    format: 1,
    state: 'pending',
    anchorId: randomUUID(),
    libraryId: JSON.parse(identity.value),
    sourceDirectory: directory,
    sourceDirectoryIdentity: directoryIdentity(directory),
    sourceDatabaseIdentity: withdrawalFileIdentity(path.join(directory, 'life.sqlite')),
  };
  db.prepare('INSERT INTO settings VALUES(?,?)').run(enrollmentSetting, JSON.stringify(request));
  return request;
}
const witnessSchema =
  "CREATE TABLE witness(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,digest TEXT NOT NULL);CREATE TRIGGER witness_no_replace BEFORE INSERT ON witness WHEN EXISTS(SELECT 1 FROM witness) BEGIN SELECT RAISE(ABORT,'witness exists');END;CREATE TRIGGER witness_no_delete BEFORE DELETE ON witness BEGIN SELECT RAISE(ABORT,'witness cannot be deleted');END;";
let expectedWitnessSignature;
function validateWitnessSchema(db) {
  if (!expectedWitnessSignature) {
    const temp = new DatabaseSync(':memory:');
    try {
      temp.exec(witnessSchema);
      expectedWitnessSignature = signature(temp);
    } finally {
      temp.close();
    }
  }
  if (JSON.stringify(signature(db)) !== JSON.stringify(expectedWitnessSignature))
    throw error('WITHDRAWAL_WITNESS', '独立记录见证结构无法核对');
}
function readWitnessFile(file) {
  if (fs.statSync(file).size > MAX_WITNESS_BYTES + 131072) throw error('WITHDRAWAL_WITNESS', '独立记录见证过大');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    validateWitnessSchema(db);
    const row = db.prepare('SELECT payload,digest FROM witness WHERE id=1').get();
    if (!row || hash(row.payload) !== row.digest) throw error('WITHDRAWAL_WITNESS', '独立记录见证内容不完整');
    return {value: JSON.parse(row.payload), digest: row.digest};
  } finally {
    db.close();
  }
}
export function preflightWithdrawalLocation(directory) {
  const resolved = path.resolve(directory);
  let ancestor = resolved;
  while (!exists(ancestor)) {
    const next = path.dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }
  const absolute = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, resolved)),
    paths = withdrawalPaths(absolute),
    requested = withdrawalPaths(resolved);
  if (absolute.toLowerCase() !== resolved.toLowerCase() && (exists(requested.root) || exists(requested.witness)))
    throw error('WITHDRAWAL_PATH', '原登记位置发生路径跳转，未打开其他资料');
  if ((exists(paths.root) || exists(paths.witness)) && !exists(path.join(absolute, 'life.sqlite')))
    throw error('WITHDRAWAL_SOURCE_MISSING', '这个位置保留着独立记录登记，但原资料库缺失；未创建空资料库。');
}
const entryHash = (sequence, previousHash, created, operationHash) =>
  hash([sequence, previousHash, created, operationHash]);
const enrollmentOperation = registration =>
  normalizeWithdrawalOperation({
    id: hash(['enrollment', registration.anchorId]),
    purpose: 'enrollment',
    intentHash: hash(registration.baseline),
    effects: registration.baseline,
  });

/** Only a source Store with its lifetime lock calls this class; no renderer operation payload enters it. */
export class WithdrawalJournal {
  constructor({directory, libraryId, assertOwner, now = Date.now, checkpoint = () => {}}) {
    this.directory = directory;
    this.libraryId = libraryId;
    this.assertOwner = assertOwner;
    this.now = now;
    this.checkpoint = checkpoint;
    this.paths = withdrawalPaths(directory);
    this.closed = false;
    this.db = null;
    this.witnessIdentity = null;
    this.ledgerIdentity = null;
    this.rootIdentity = null;
  }
  footprint() {
    return exists(this.paths.root) || exists(this.paths.witness);
  }
  sourceIdentity() {
    this.assertOwner();
    return {
      sourceDirectory: this.directory,
      sourceDirectoryIdentity: directoryIdentity(this.directory),
      sourceDatabaseIdentity: withdrawalFileIdentity(path.join(this.directory, 'life.sqlite')),
    };
  }
  checkSource(record) {
    const current = this.sourceIdentity();
    if (record.libraryId !== this.libraryId || Object.keys(current).some(k => record[k] !== current[k]))
      throw error('WITHDRAWAL_SOURCE_CHANGED', '独立记录登记与当前资料库、文件或规范位置不一致');
  }
  // The second link can only be the private, named allocation of this pending
  // enrollment. Other hard links never confer permission to change either name.
  finishWitnessPublication(witness, identity, finish) {
    const validAllocation =
      typeof witness.allocationId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(witness.allocationId);
    if (
      !validAllocation ||
      witness.state !== 'enrolling' ||
      witness.bindingConfirmed ||
      witness.anchorId !== this.expectedAnchorId ||
      exists(this.paths.root)
    ) {
      throw error('WITHDRAWAL_PATH', '见证文件有无法核对的额外链接。');
    }
    const privateFile = this.paths.witness + '.prepare-' + witness.allocationId;
    if (!exists(privateFile) || withdrawalFileIdentity(privateFile, {links: 2n}) !== identity) {
      throw error('WITHDRAWAL_PATH', '见证文件的第二个位置不是本次登记的准备文件。');
    }
    if (!finish) throw error('WITHDRAWAL_ENROLLMENT', '独立见证已经发布，请继续完成原登记。');
    if (withdrawalFileIdentity(this.paths.witness, {links: 2n}) !== identity) {
      throw error('WITHDRAWAL_REPLACED', '登记见证在核对时发生变化。');
    }
    fs.unlinkSync(privateFile);
    if (withdrawalFileIdentity(this.paths.witness) !== identity) throw error('WITHDRAWAL_REPLACED', '登记见证已改变。');
  }
  readWitness({finishPublication = false} = {}) {
    this.assertOwner();
    if (this.closed) throw error('WITHDRAWAL_CLOSED', '独立记录来源已关闭');
    const file = this.paths.witness;
    if (!exists(file)) throw error('WITHDRAWAL_WITNESS_MISSING', '独立记录的登记或最新进度见证缺失');
    const paired = fs.lstatSync(file, {bigint: true}).nlink === 2n;
    const identity = withdrawalFileIdentity(file, {links: paired ? 2n : 1n});
    if (this.witnessIdentity && this.witnessIdentity !== identity)
      throw error('WITHDRAWAL_REPLACED', '独立记录见证文件已被替换');
    let read;
    try {
      read = readWitnessFile(file);
    } catch {
      throw error('WITHDRAWAL_WITNESS', '独立记录见证无法读取');
    }
    const w = read.value;
    if (w.witnessFileIdentity !== identity) throw error('WITHDRAWAL_REPLACED', '见证文件身份不匹配');
    if (
      w.format !== 1 ||
      typeof w.bindingConfirmed !== 'boolean' ||
      !['enrolling', 'active'].includes(w.state) ||
      typeof w.anchorId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(w.anchorId) ||
      !Number.isSafeInteger(w.startedAt) ||
      typeof w.baselineHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(w.baselineHash)
    ) {
      throw error('WITHDRAWAL_WITNESS', '独立记录登记格式不完整');
    }
    if (
      w.state === 'enrolling'
        ? !Array.isArray(w.baseline) || hash(normalizeWithdrawalEffects(w.baseline)) !== w.baselineHash
        : w.baseline !== null
    ) {
      throw error('WITHDRAWAL_WITNESS', '独立记录的登记起点不一致');
    }
    this.checkSource(w);
    if (this.expectedAnchorId && this.expectedAnchorId !== w.anchorId)
      throw error('WITHDRAWAL_ANCHOR', '库外登记与原资料要求的登记身份不符');
    if (paired) this.finishWitnessPublication(w, identity, finishPublication);
    this.witnessIdentity = identity;
    this.witnessDigest = read.digest;
    return w;
  }
  publishFirstWitness(value) {
    this.assertOwner();
    if (
      value.state !== 'enrolling' ||
      !this.expectedAnchorId ||
      value.anchorId !== this.expectedAnchorId ||
      exists(this.paths.witness) ||
      exists(this.paths.root)
    ) {
      throw error('WITHDRAWAL_REPLACED', '首次见证的位置或登记身份不匹配。');
    }
    const allocationId = randomUUID();
    const privateFile = this.paths.witness + '.prepare-' + allocationId;
    const fd = fs.openSync(privateFile, 'wx', 0o600);
    fs.closeSync(fd);
    const identity = withdrawalFileIdentity(privateFile);
    let linked = false;
    try {
      this.checkpoint('after-first-witness-allocation');
      const initial = {...value, allocationId, witnessFileIdentity: identity};
      const payload = JSON.stringify(initial);
      if (Buffer.byteLength(payload) > MAX_WITNESS_BYTES) throw error('WITHDRAWAL_SIZE', '本次停用记录过大');
      const digest = hash(payload);
      if (withdrawalFileIdentity(privateFile) !== identity || fs.statSync(privateFile).size !== 0) {
        throw error('WITHDRAWAL_REPLACED', '准备文件在写入之前发生变化。');
      }
      const db = new DatabaseSync(privateFile);
      try {
        db.exec('PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
        db.exec(witnessSchema);
        db.prepare('INSERT INTO witness VALUES(1,?,?)').run(payload, digest);
        this.checkpoint('before-first-witness-commit');
        db.exec('COMMIT');
      } finally {
        db.close();
      }
      this.checkpoint('after-first-witness-commit');
      if (withdrawalFileIdentity(privateFile) !== identity || readWitnessFile(privateFile).digest !== digest) {
        throw error('WITHDRAWAL_WITNESS', '首次见证内容不完整，无法发布。');
      }
      this.checkSource(value);
      // link is atomic and fails if the official name already exists.
      fs.linkSync(privateFile, this.paths.witness);
      linked = true;
      this.checkpoint('after-first-witness-link');
      this.readWitness({finishPublication: true});
      this.checkpoint('after-first-witness-publication');
    } finally {
      // A real process exit may leave a private allocation. A later attempt
      // uses a fresh name. Never remove a different file or a published link.
      if (!linked && exists(privateFile)) {
        try {
          if (withdrawalFileIdentity(privateFile) === identity) fs.unlinkSync(privateFile);
        } catch {
          /* An unverified preparation file is not an authority. */
        }
      }
    }
  }
  writeWitness(value) {
    if (this.witnessIdentity === null) return this.publishFirstWitness(value);
    const file = this.paths.witness;
    if (!exists(file) || withdrawalFileIdentity(file) !== this.witnessIdentity) {
      throw error('WITHDRAWAL_REPLACED', '独立记录见证文件发生替换');
    }
    const payload = JSON.stringify({...value, witnessFileIdentity: this.witnessIdentity});
    if (Buffer.byteLength(payload) > MAX_WITNESS_BYTES) throw error('WITHDRAWAL_SIZE', '本次停用记录过大，未写入见证');
    const digest = hash(payload);
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
      validateWitnessSchema(db);
      const old = db.prepare('SELECT payload,digest FROM witness WHERE id=1').get();
      if (!old || old.digest !== this.witnessDigest || hash(old.payload) !== old.digest) {
        throw error('WITHDRAWAL_WITNESS_CHANGED', '更新前独立记录见证已经变化');
      }
      const prior = JSON.parse(old.payload);
      if (
        prior.anchorId !== value.anchorId ||
        prior.libraryId !== value.libraryId ||
        (prior.bindingConfirmed && !value.bindingConfirmed) ||
        (prior.state === 'active' &&
          (value.state !== 'active' ||
            value.sequence < prior.sequence ||
            value.databaseSequence < prior.databaseSequence ||
            (value.sequence === prior.sequence &&
              (value.headHash !== prior.headHash || (prior.pending && !value.pending)))))
      ) {
        throw error('WITHDRAWAL_WITNESS_CHANGED', '不能降低或覆盖已见证进度');
      }
      db.prepare('UPDATE witness SET payload=?,digest=? WHERE id=1 AND digest=?').run(payload, digest, old.digest);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    this.witnessDigest = digest;
  }
  openExisting(registration) {
    if (!exists(this.paths.root) || !exists(this.paths.file))
      throw error('WITHDRAWAL_LEDGER_MISSING', '独立记录账本缺失；未建立空账本代替');
    const rootId = directoryIdentity(this.paths.root),
      fileId = withdrawalFileIdentity(this.paths.file);
    if ((this.rootIdentity && rootId !== this.rootIdentity) || (this.ledgerIdentity && fileId !== this.ledgerIdentity))
      throw error('WITHDRAWAL_REPLACED', '独立记录账本或目录已被替换');
    if (fs.statSync(this.paths.file).size > MAX_LEDGER_BYTES)
      throw error('WITHDRAWAL_SIZE', '独立记录超出本轮支持大小');
    this.rootIdentity = rootId;
    this.ledgerIdentity = fileId;
    if (!this.db) this.db = new DatabaseSync(this.paths.file);
    validateLedgerSchema(this.db);
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    const row = this.db.prepare('SELECT * FROM anchor WHERE id=1').get();
    if (!row) throw error('WITHDRAWAL_ANCHOR', '独立记录缺少登记依据');
    let metadata;
    try {
      metadata = JSON.parse(row.metadata_json);
    } catch {
      throw error('WITHDRAWAL_ANCHOR', '独立记录登记损坏');
    }
    if (
      metadata.format !== 1 ||
      metadata.anchorId !== registration.anchorId ||
      metadata.ledgerDirectoryIdentity !== rootId ||
      metadata.ledgerFileIdentity !== fileId ||
      metadata.witnessFileIdentity !== this.witnessIdentity ||
      metadata.baselineHash !== registration.baselineHash ||
      metadata.startedAt !== registration.startedAt ||
      hash(metadata) !== row.metadata_hash
    )
      throw error('WITHDRAWAL_ANCHOR', '独立记录身份或指纹不一致');
    this.checkSource(metadata);
    return {metadata, genesis: row.metadata_hash};
  }
  readEntries(metadata, genesis) {
    let previous = genesis,
      sequence = 0;
    const entries = [],
      hashes = [genesis],
      operations = new Set();
    for (const row of this.db.prepare('SELECT * FROM entries ORDER BY sequence').all()) {
      let operation;
      try {
        operation = normalizeWithdrawalOperation(JSON.parse(row.operation_json));
      } catch {
        throw error('WITHDRAWAL_ENTRY', '独立记录包含不支持或不完整的操作');
      }
      const operationHash = hash(operation);
      if (
        row.sequence !== ++sequence ||
        !Number.isSafeInteger(row.created) ||
        row.operation_id !== operation.id ||
        operations.has(operation.id) ||
        JSON.stringify(operation) !== row.operation_json ||
        row.operation_hash !== operationHash ||
        row.previous_hash !== previous ||
        entryHash(row.sequence, previous, row.created, operationHash) !== row.entry_hash
      )
        throw error('WITHDRAWAL_CHAIN', '独立记录序号、完整操作或哈希链不一致');
      if (
        (sequence === 1 &&
          (operation.purpose !== 'enrollment' ||
            operation.id !== hash(['enrollment', metadata.anchorId]) ||
            operation.intentHash !== metadata.baselineHash ||
            hash(operation.effects) !== metadata.baselineHash)) ||
        (sequence > 1 && operation.purpose === 'enrollment')
      )
        throw error('WITHDRAWAL_CHAIN', '独立记录的起点或后续操作不一致');
      operations.add(operation.id);
      entries.push({sequence: row.sequence, operation, created: row.created, entryHash: row.entry_hash});
      previous = row.entry_hash;
      hashes.push(previous);
    }
    return {
      metadata,
      genesis,
      entries,
      hashes,
      sequence,
      headHash: previous,
      effects: withdrawalEffectsFromEntries(metadata, entries),
    };
  }
  appendEntry(operation, created, expectedSequence, expectedPrevious) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const last = this.db.prepare('SELECT sequence,entry_hash FROM entries ORDER BY sequence DESC LIMIT 1').get(),
        anchor = this.db.prepare('SELECT metadata_hash FROM anchor WHERE id=1').get();
      if (
        (last?.sequence || 0) + 1 !== expectedSequence ||
        (last?.entry_hash || anchor.metadata_hash) !== expectedPrevious
      )
        throw error('WITHDRAWAL_CHANGED', '独立记录进度发生变化');
      const operationHash = hash(operation),
        digest = entryHash(expectedSequence, expectedPrevious, created, operationHash);
      this.db
        .prepare(
          'INSERT INTO entries(sequence,operation_id,operation_json,operation_hash,created,previous_hash,entry_hash) VALUES(?,?,?,?,?,?,?)'
        )
        .run(
          expectedSequence,
          operation.id,
          JSON.stringify(operation),
          operationHash,
          created,
          expectedPrevious,
          digest
        );
      this.db.exec('COMMIT');
      return digest;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw e;
    }
  }
  enroll(baseline) {
    this.assertOwner();
    let w;
    if (exists(this.paths.witness)) {
      w = this.readWitness({finishPublication: true});
      if (w.state === 'active') return this.readVerified();
      if (w.baselineHash !== hash(normalizeWithdrawalEffects(baseline)))
        throw error('WITHDRAWAL_COVERAGE', '登记开始后原资料的停用对象已经变化，不能确认原登记');
    } else {
      if (exists(this.paths.root))
        throw error('WITHDRAWAL_WITNESS_MISSING', '已经存在独立记录痕迹但缺少登记，未重新建立空账本');
      const effects = normalizeWithdrawalEffects(baseline);
      w = {
        format: 1,
        state: 'enrolling',
        bindingConfirmed: false,
        anchorId: this.expectedAnchorId || randomUUID(),
        libraryId: this.libraryId,
        ...this.sourceIdentity(),
        startedAt: this.now(),
        baseline: effects,
        baselineHash: hash(effects),
      };
      this.writeWitness(w);
    }
    this.checkpoint('after-withdrawal-registration');
    if (!exists(this.paths.root)) fs.mkdirSync(this.paths.root);
    const rootId = directoryIdentity(this.paths.root);
    if (!this.db) {
      if (exists(this.paths.file)) withdrawalFileIdentity(this.paths.file);
      this.db = new DatabaseSync(this.paths.file);
    }
    this.db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
      const metadata = {
        format: 1,
        anchorId: w.anchorId,
        libraryId: this.libraryId,
        ...this.sourceIdentity(),
        startedAt: w.startedAt,
        baselineHash: w.baselineHash,
        witnessFileIdentity: this.witnessIdentity,
        ledgerDirectoryIdentity: rootId,
        ledgerFileIdentity: withdrawalFileIdentity(this.paths.file),
      };
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(ledgerSchema);
        this.db.prepare('INSERT INTO anchor VALUES(1,?,?)').run(JSON.stringify(metadata), hash(metadata));
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    const {metadata, genesis} = this.openExisting(w);
    let data = this.readEntries(metadata, genesis);
    const operation = enrollmentOperation(w);
    if (data.sequence === 0) this.appendEntry(operation, w.startedAt, 1, genesis);
    data = this.readEntries(metadata, genesis);
    if (data.sequence !== 1 || hash(data.entries[0].operation) !== hash(operation))
      throw error('WITHDRAWAL_ENROLLMENT', '登记过程与完整初始操作不一致，保持关闭');
    this.checkpoint('after-withdrawal-enrollment-ledger');
    this.writeWitness({
      ...w,
      state: 'active',
      baseline: null,
      genesis,
      sequence: data.sequence,
      headHash: data.headHash,
      databaseSequence: 0,
      databaseHash: genesis,
      pending: null,
    });
    this.checkpoint('after-withdrawal-enrollment-witness');
    return data;
  }
  readVerified(progress = null) {
    let w = this.readWitness();
    if (w.state !== 'active') throw error('WITHDRAWAL_ENROLLMENT', '独立记录登记未完成，不能按未受管资料继续执行');
    const {metadata, genesis} = this.openExisting(w);
    let data = this.readEntries(metadata, genesis);
    if (
      this.highWater &&
      (data.sequence < this.highWater.sequence || data.hashes[this.highWater.sequence] !== this.highWater.hash)
    )
      throw error('WITHDRAWAL_SESSION_ROLLBACK', '独立记录低于本次运行已核对的进度');
    if (
      (!w.bindingConfirmed && w.databaseSequence !== 0) ||
      !Number.isSafeInteger(w.databaseSequence) ||
      w.databaseSequence < 0 ||
      w.databaseSequence > w.sequence ||
      data.hashes[w.databaseSequence] !== w.databaseHash
    )
      throw error('WITHDRAWAL_DATABASE_WITNESS', '独立记录中的资料进度见证不一致');
    if (progress && progress.applied_sequence < w.databaseSequence)
      throw error('WITHDRAWAL_DATABASE_ROLLBACK', '资料进度落后于已经确认应用的独立记录，保持关闭');
    if (
      w.genesis !== genesis ||
      !Number.isSafeInteger(w.sequence) ||
      w.sequence < 1 ||
      w.sequence > data.sequence ||
      data.hashes[w.sequence] !== w.headHash
    )
      throw error('WITHDRAWAL_WITNESS_AHEAD', '账本缺少见证要求的完整记录，或出现同序号分叉');
    if (
      progress &&
      (progress.anchor_id !== metadata.anchorId ||
        progress.library_id !== metadata.libraryId ||
        progress.genesis_hash !== genesis ||
        progress.applied_sequence > data.sequence ||
        data.hashes[progress.applied_sequence] !== progress.applied_hash)
    )
      throw error('WITHDRAWAL_PROGRESS', '资料库要求的进度超过或不同于独立记录');
    if (w.pending) {
      const pending = w.pending;
      let operation;
      try {
        operation = normalizeWithdrawalOperation(pending.operation);
      } catch {
        throw error('WITHDRAWAL_PENDING', '独立记录中的待完成操作无法核对');
      }
      if (
        JSON.stringify(operation) !== JSON.stringify(pending.operation) ||
        pending.sequence !== w.sequence + 1 ||
        pending.previousHash !== w.headHash ||
        pending.operationHash !== hash(operation) ||
        !Number.isSafeInteger(pending.created)
      )
        throw error('WITHDRAWAL_PENDING', '待完成操作与已见证进度不一致');
      if (data.sequence === w.sequence) {
        this.appendEntry(operation, pending.created, pending.sequence, pending.previousHash);
        data = this.readEntries(metadata, genesis);
      }
      const completed = data.entries[pending.sequence - 1];
      if (!completed || hash(completed.operation) !== pending.operationHash || completed.created !== pending.created)
        throw error('WITHDRAWAL_PENDING', '账本记录不是这一完整待完成操作');
      if (
        data.sequence > pending.sequence &&
        (!progress || progress.applied_sequence !== data.sequence || progress.applied_hash !== data.headHash)
      )
        throw error('WITHDRAWAL_UNWITNESSED', '存在不能用当前见证或资料进度证明的后续记录');
      w = {...w, sequence: data.sequence, headHash: data.headHash, pending: null};
      this.writeWitness(w);
    } else if (data.sequence !== w.sequence) {
      if (!progress || progress.applied_sequence !== data.sequence || progress.applied_hash !== data.headHash)
        throw error('WITHDRAWAL_UNWITNESSED', '账本领先，但缺少同一完整操作的见证，保持关闭');
      w = {...w, sequence: data.sequence, headHash: data.headHash};
      this.writeWitness(w);
    }
    this.highWater = {sequence: data.sequence, hash: data.headHash};
    return {...data, bindingConfirmed: w.bindingConfirmed, databaseSequence: w.databaseSequence};
  }
  confirmBinding(progress) {
    const data = this.readVerified(progress);
    if (progress.applied_sequence !== data.sequence || progress.applied_hash !== data.headHash)
      throw error('WITHDRAWAL_BINDING', '登记与资料中的进度尚未完全一致');
    const w = this.readWitness();
    if (!w.bindingConfirmed || w.databaseSequence !== progress.applied_sequence) {
      this.writeWitness({
        ...w,
        bindingConfirmed: true,
        databaseSequence: progress.applied_sequence,
        databaseHash: progress.applied_hash,
      });
      this.checkpoint('after-withdrawal-binding-confirmed');
    }
    return {...data, bindingConfirmed: true, databaseSequence: progress.applied_sequence};
  }
  acknowledgeDatabase(progress) {
    const data = this.readVerified(progress),
      w = this.readWitness();
    if (!w.bindingConfirmed) throw error('WITHDRAWAL_BINDING', '登记尚未完成');
    if (progress.applied_sequence !== data.sequence || progress.applied_hash !== data.headHash)
      throw error('WITHDRAWAL_PROGRESS', '停用覆盖尚未全部应用');
    if (w.databaseSequence !== progress.applied_sequence) {
      this.writeWitness({...w, databaseSequence: progress.applied_sequence, databaseHash: progress.applied_hash});
      this.checkpoint('after-withdrawal-database-witness');
    }
    return {...data, databaseSequence: progress.applied_sequence};
  }
  record(input, progress) {
    const operation = normalizeWithdrawalOperation(input),
      data = this.readVerified(progress);
    if (!data.bindingConfirmed) throw error('WITHDRAWAL_BINDING', '独立记录登记尚未完成');
    const existing = data.entries.find(e => e.operation.id === operation.id);
    if (existing) {
      if (hash(existing.operation) !== hash(operation))
        throw error('WITHDRAWAL_OPERATION_CONFLICT', '同一操作身份包含不同停用集合');
      return data;
    }
    if (fs.statSync(this.paths.file).size + Buffer.byteLength(JSON.stringify(operation)) + 65536 > MAX_LEDGER_BYTES)
      throw error('WITHDRAWAL_SIZE', '独立记录剩余空间不足，未开始本次停用');
    const w = this.readWitness(),
      pending = {
        sequence: data.sequence + 1,
        previousHash: data.headHash,
        created: this.now(),
        operation,
        operationHash: hash(operation),
      };
    this.writeWitness({...w, pending});
    this.checkpoint('after-withdrawal-intent');
    this.appendEntry(operation, pending.created, pending.sequence, pending.previousHash);
    this.checkpoint('after-withdrawal-ledger');
    const next = this.readEntries(data.metadata, data.genesis);
    this.writeWitness({...w, sequence: next.sequence, headHash: next.headHash, pending: null});
    this.highWater = {sequence: next.sequence, hash: next.headHash};
    this.checkpoint('after-withdrawal-witness');
    return next;
  }
  close() {
    this.closed = true;
    this.db?.close();
    this.db = null;
  }
}
