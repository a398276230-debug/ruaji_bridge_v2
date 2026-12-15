import fs from 'node:fs';
import path from 'node:path';
import { OpenAiCompatibleAdapter } from '../adapters/model/openai-compatible.js';

/** Bridge-side evidence of real inbound messages, indexed by execution key and business-day tag. */
export class InboundActivityStore {
  constructor({ cacheDir, persistEnabled = true, cutoffHour = 7, rotationsPerDay = 1, logger } = {}) {
    this.file = cacheDir ? path.join(cacheDir, 'inbound_activity.json') : null;
    this.cutoffHour = cutoffHour;
    this.rotationsPerDay = rotationsPerDay;
    this.persistEnabled = persistEnabled;
    this.log = logger?.child({ component: 'inbound-activity' }) ?? console;
    this.days = new Map();
    this.load();
  }

  _key(executionKey, businessTag) {
    if (typeof executionKey !== 'string' || !/^(?:group|private)_[1-9]\d{0,19}$/.test(executionKey)
      || typeof businessTag !== 'string' || !/^\d{8}(?:_[1-9]|_1[0-2])?$/.test(businessTag)) return null;
    return `${executionKey}|${businessTag}`;
  }

  _tag(timestamp) {
    return OpenAiCompatibleAdapter.getBusinessDateTag(Number(timestamp) * 1000, this.cutoffHour, this.rotationsPerDay);
  }

  record(executionKey, timestamp) {
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || ts <= 0 || !Number.isFinite(+new Date(ts * 1000))) return false;
    const key = this._key(executionKey, this._tag(ts));
    if (!key) return false;
    // 每个业务周期只需要一条入站证据，避免活跃群每条消息都重写全量文件。
    if (this.days.has(key)) return true;
    this.days.set(key, ts);
    this.save();
    return true;
  }

  has(executionKey, businessTag) {
    return this.days.has(this._key(executionKey, businessTag));
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [key, value] of Object.entries(raw ?? {})) {
        const split = key.lastIndexOf('|');
        if (split > 0 && this._key(key.slice(0, split), key.slice(split + 1))
          && Number.isSafeInteger(value) && value > 0 && Number.isFinite(+new Date(value * 1000))
          && this._tag(value) === key.slice(split + 1)) this.days.set(key, value);
      }
    } catch (err) {
      this.log.warn('入站活动记录加载失败', { code: err.code ?? err.name });
    }
  }

  save() {
    if (!this.persistEnabled || !this.file) return;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.days)), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log.warn('入站活动记录保存失败', { code: err.code ?? err.name });
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}
