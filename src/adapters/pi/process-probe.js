/**
 * adapters/pi/process-probe.js — 隔离的只读 Pi 进程探测模块
 *
 * 职责：
 *   1. 通过 child_process.execFile（带超时）调用 PowerShell 查询 Win32_Process 中
 *      Name='node.exe' 且命令行/路径含 pi-coding-agent 或 pi-run 的进程。
 *   2. 区分交互常驻会话（无 -p/--print 或带 --resume）与后台任务（含 -p/--print），
 *      提取 PID、启动时间、模型与 prompt 线索。
 *   3. 严格 try/catch 隔离与短时缓存（默认 3000ms），任何失败静默返回空列表，绝不影响桥接主流程。
 */

import { execFile } from 'node:child_process';

const PS_QUERY = [
  "$procs = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue |",
  "Where-Object { $_.CommandLine -match 'pi-coding-agent|pi-run' -or $_.ExecutablePath -match 'pi-coding-agent|pi-run' } |",
  'Select-Object ProcessId, CreationDate, CommandLine;',
  'if ($null -eq $procs) { "[]" } else { $procs | ConvertTo-Json -Compress }',
].join(' ');

/**
 * 解析 PowerShell JSON 中的 CreationDate（例如 "/Date(1795700082405)/" 或 ISO 字符串）
 * @param {unknown} raw
 * @returns {string|null}
 */
export function parseCreationDate(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  const msMatch = str.match(/\/Date\((\d+)(?:[+-]\d+)?\)\//);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  const parsed = Date.parse(str);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return null;
}

/**
 * 从命令行字符串解析 Pi 进程模式（交互常驻 vs 后台单次任务）、模型及 prompt 线索
 * @param {string} commandLine
 * @returns {{
 *   mode: 'interactive'|'background',
 *   modeLabel: string,
 *   model: string,
 *   provider: string,
 *   hint: string,
 *   summary: string
 * }}
 */
export function parsePiCommandLine(commandLine) {
  const cmd = String(commandLine ?? '').trim();
  const isBackground = /(?:^|\s)(?:-p|--print)(?:\s|$)/.test(cmd);
  const isResume = /(?:^|\s)(?:-r|--resume|--continue|-c)(?:\s|$)/.test(cmd);

  const modelMatch = cmd.match(/(?:--model|-m)\s+([^\s"']+|"[^"]+"|'[^']+')/);
  const providerMatch = cmd.match(/--provider\s+([^\s"']+|"[^"]+"|'[^']+')/);
  const model = modelMatch ? modelMatch[1].replace(/^['"]|['"]$/g, '') : '';
  const provider = providerMatch ? providerMatch[1].replace(/^['"]|['"]$/g, '') : '';

  let hint = '';
  const atFileMatch = cmd.match(/(?:^|\s)@([^\s"']+|"[^"]+")/);
  if (atFileMatch) {
    hint = `@${atFileMatch[1].replace(/^['"]|['"]$/g, '')}`;
  } else if (isBackground) {
    const printArgMatch = cmd.match(/(?:-p|--print)\s+([^\s].*)$/);
    if (printArgMatch) {
      hint = printArgMatch[1].trim().slice(0, 80);
    }
  } else if (isResume) {
    hint = '--resume';
  }

  const mode = isBackground ? 'background' : 'interactive';
  const modeLabel = isBackground ? '后台任务 (-p)' : (isResume ? '交互常驻 (--resume)' : '交互常驻');
  const summaryParts = [modeLabel];
  if (model) summaryParts.push(`model=${model}`);
  if (hint) summaryParts.push(hint);

  return {
    mode,
    modeLabel,
    model,
    provider,
    hint,
    summary: summaryParts.join(' · '),
  };
}

export class ProcessProbe {
  /**
   * @param {object} [opts]
   * @param {number} [opts.cacheTtlMs=3000]
   * @param {number} [opts.timeoutMs=4000]
   * @param {Function} [opts.execFileImpl]
   * @param {object} [opts.logger]
   */
  constructor(opts = {}) {
    this.cacheTtlMs = opts.cacheTtlMs ?? 3000;
    this.timeoutMs = opts.timeoutMs ?? 4000;
    this.execFileImpl = opts.execFileImpl ?? execFile;
    this.log = opts.logger?.child?.({ component: 'pi-process-probe' }) ?? opts.logger ?? console;
    this._cache = { expiresAt: 0, processes: null };
  }

  /**
   * 探测当前运行中的 Pi 进程列表
   * @param {object} [opts]
   * @param {boolean} [opts.forceRefresh=false]
   * @returns {Promise<Array<{
   *   pid: number,
   *   startedAt: string|null,
   *   commandLine: string,
   *   mode: 'interactive'|'background',
   *   modeLabel: string,
   *   model: string,
   *   provider: string,
   *   hint: string,
   *   summary: string
   * }>>}
   */
  async listPiProcesses({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._cache.processes && now < this._cache.expiresAt) {
      return this._cache.processes;
    }

    try {
      const stdout = await this._runPowerShell();
      const processes = this._parseOutput(stdout);
      if (this.cacheTtlMs > 0) {
        this._cache = {
          expiresAt: now + this.cacheTtlMs,
          processes,
        };
      }
      return processes;
    } catch (err) {
      this.log.debug?.('Pi 进程探针执行失败（已静默降级）', { error: err?.message });
      return [];
    }
  }

  _runPowerShell() {
    return new Promise((resolve, reject) => {
      this.execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', PS_QUERY],
        { timeout: this.timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (err) return reject(err);
          resolve(String(stdout ?? '').trim());
        },
      );
    });
  }

  _parseOutput(stdout) {
    if (!stdout) return [];
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return [];
    }
    const items = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : []);
    const out = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const pid = Number(item.ProcessId);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      const commandLine = String(item.CommandLine ?? '').trim();
      const startedAt = parseCreationDate(item.CreationDate);
      const info = parsePiCommandLine(commandLine);
      out.push({
        pid,
        startedAt,
        commandLine,
        ...info,
      });
    }
    return out;
  }
}
