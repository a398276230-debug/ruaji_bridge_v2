import fs from 'node:fs';
import path from 'node:path';
import { HANDOFF_DAY_MS, compareHandoffTags, isHandoffTag, matchesHandoffSession, parseHandoffKey } from '../contracts/daily-handoff.js';

/** 每个目标独立目录，每个旧周期独立文件；读取和写入都作身份校验。 */
export class HandoffStore {
  constructor({ cacheDir, sessionPrefix = 'qq_', logger }) {
    this.dir = path.join(cacheDir, 'handoffs');
    this.prefix = sessionPrefix;
    this.log = logger?.child({ component: 'handoff-store' }) ?? console;
  }

  _file(sessionKey, tag) {
    const scope = parseHandoffKey(sessionKey);
    return scope && isHandoffTag(tag) ? path.join(this.dir, scope.chatType, scope.targetId, `${tag}.json`) : null;
  }

  _valid(record, scope, tag) {
    return !!record && !!scope && record.chatType === scope.chatType && String(record.targetId) === scope.targetId
      && record.sessionKey === scope.sessionKey && record.oldTag === tag
      && matchesHandoffSession(record.oldSessionId, scope, tag, this.prefix)
      && (record.newTagExpectation === null || (isHandoffTag(record.newTagExpectation) && compareHandoffTags(record.newTagExpectation, tag) > 0))
      && Number.isFinite(record.createdAt) && typeof record.content === 'string'
      && typeof record.expired === 'boolean' && typeof record.prepareAttempted === 'boolean'
      && (record.deliveredSessionId === null || (record.content && record.newTagExpectation
        && matchesHandoffSession(record.deliveredSessionId, scope, record.newTagExpectation, this.prefix)))
      && (record.deliveredAt === null || (record.deliveredSessionId && Number.isFinite(record.deliveredAt)));
  }

  read(scope, tag) {
    const file = this._file(scope.sessionKey, tag);
    const keyScope = parseHandoffKey(scope.sessionKey);
    if (!file || scope.chatType !== keyScope.chatType || String(scope.targetId) !== keyScope.targetId) return null;
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (this._valid(record, scope, tag)) return record;
      this.log.warn('交接文件身份或状态不符，拒绝读取', { file });
    } catch (err) {
      if (err.code !== 'ENOENT') this.log.warn('交接文件读取失败', { file, code: err.code });
    }
    return null;
  }

  write(scope, tag, record) {
    const file = this._file(scope.sessionKey, tag);
    const keyScope = parseHandoffKey(scope.sessionKey);
    if (!file || scope.chatType !== keyScope.chatType || String(scope.targetId) !== keyScope.targetId
      || !this._valid(record, scope, tag)) return false;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      // 不覆盖来历不明或损坏的文件；磁盘写失败时也绝不向模型发未占位的轮次。
      if (fs.existsSync(file) && !this.read(scope, tag)) return false;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
      return true;
    } catch (err) {
      this.log.warn('交接状态保存失败', { file, code: err.code });
      try { fs.unlinkSync(tmp); } catch { /* 无残留 */ }
      return false;
    }
  }

  /** 无全局正文索引；扫描仅用于保留期清理和查找待主动投递的目标。 */
  *scopes() {
    for (const chatType of ['group', 'private']) {
      for (const folder of this._entries(path.join(this.dir, chatType))) {
        if (!folder.isDirectory()) continue;
        const scope = parseHandoffKey(`${chatType}_${folder.name}`);
        if (scope) yield scope;
      }
    }
  }

  prune(now, retainDays) {
    for (const scope of this.scopes()) {
      const dir = path.join(this.dir, scope.chatType, scope.targetId);
      for (const entry of this._entries(dir)) {
        const tag = entry.name.slice(0, -5);
        if (!entry.isFile() || !entry.name.endsWith('.json') || !isHandoffTag(tag)) continue;
        const record = this.read(scope, tag);
        if (!record || record.createdAt >= now - retainDays * HANDOFF_DAY_MS) continue;
        try { fs.unlinkSync(this._file(scope.sessionKey, tag)); }
        catch (err) { this.log.warn('清理过期交接失败', { sessionKey: scope.sessionKey, tag, code: err.code }); }
      }
      try { fs.rmdirSync(dir); } catch { /* 仍有保留记录 */ }
    }
  }

  _entries(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) {
      if (err.code !== 'ENOENT') this.log.warn('扫描交接目录失败', { dir, code: err.code });
      return [];
    }
  }
}
