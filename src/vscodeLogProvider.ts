import * as fs from 'fs/promises';
import * as path from 'path';
import type { ExtensionSettings, SourceHealth, UsageRecord } from './types';
import type { SafeLogger } from './logger';

const MAX_FILES = 200;
const MAX_BYTES_PER_FILE = 64 * 1024 * 1024;

export interface VscodeLogCollectResult {
  records: UsageRecord[];
  health: SourceHealth;
}

function num(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  return 0;
}

/**
 * 只读扫描 VS Code CodeBuddy 插件日志，补齐桌面端 trace 覆盖不到的请求级 Token。
 *
 * 日志行形如：
 * [2026/12/18 10:13:16.439] [Info] [BaseAgent:craft] [reqId] notifyStepEnd, step: 1,
 *   requestId: <32hex>, ..., usage: {"inputTokens":30878,"outputTokens":194,
 *   "totalTokens":31072,"cacheTokens":1792,...}
 *
 * 同一 requestId 会有多个 step，totalTokens 是累计快照且逐步递增；面板「最近请求」
 * 与桌面 trace 的口径一致——取最后一步的 totalTokens，因此这里按 requestId 保留
 * 最后一个 step 的记录，避免重复计数。
 */
export class VscodeLogProvider {
  private readonly fileCache = new Map<string, { size: number; mtimeMs: number; records: UsageRecord[] }>();

  constructor(private readonly logger: SafeLogger) {}

  reset(): void {
    this.fileCache.clear();
  }

  async collect(settings: ExtensionSettings, reset = false): Promise<VscodeLogCollectResult> {
    if (reset) {
      this.fileCache.clear();
    }
    const dir = settings.vscodeLogDir;
    const cutoff = settings.scanDays > 0 ? Date.now() - settings.scanDays * 24 * 60 * 60 * 1000 : 0;

    let files: string[] = [];
    try {
      await fs.access(dir);
      files = await this.listFiles(dir);
    } catch {
      return {
        records: [],
        health: {
          key: 'vscode-log',
          ok: true,
          message: '未找到 VS Code 插件日志目录（该项为可选补充源）',
          checkedAt: Date.now()
        }
      };
    }

    const byRequest = new Map<string, UsageRecord>();
    let reused = 0;
    let linesRead = 0;
    let parseErrors = 0;
    for (const file of files.slice(0, MAX_FILES)) {
      try {
        const stat = await fs.stat(file);
        if (cutoff > 0 && stat.mtimeMs < cutoff) {
          continue;
        }
        if (stat.size > MAX_BYTES_PER_FILE) {
          continue;
        }
        const cached = this.fileCache.get(file);
        let fileRecords: UsageRecord[];
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          fileRecords = cached.records;
          reused++;
        } else {
          const text = await fs.readFile(file, 'utf8');
          linesRead += text.split('\n').length;
          fileRecords = this.parseFile(text);
          this.fileCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, records: fileRecords });
        }
        for (const record of fileRecords) {
          if (!record.requestId) {
            continue;
          }
          const prev = byRequest.get(record.requestId);
          if (!prev || record.ts >= prev.ts) {
            byRequest.set(record.requestId, record);
          }
        }
      } catch (err) {
        parseErrors++;
        this.logger.warn(`读取 VS Code 日志失败 ${path.basename(file)}：${err instanceof Error ? err.message : '未知错误'}`);
      }
    }

    const records = [...byRequest.values()];
    const message = `扫描 ${files.length} 个 VS Code 日志文件（${reused} 个复用缓存），提取 ${records.length} 条请求级 Token${parseErrors > 0 ? `；跳过 ${parseErrors} 个文件` : ''}`;
    return { records, health: { key: 'vscode-log', ok: true, message, checkedAt: Date.now() } };
  }

  private parseFile(text: string): UsageRecord[] {
    const out: UsageRecord[] = [];
    for (const line of text.split('\n')) {
      if (line.indexOf('notifyStepEnd') < 0 || line.indexOf('usage: ') < 0) {
        continue;
      }
      const requestId = this.readField(line, 'requestId: ', 32);
      if (!requestId || !/^[0-9a-f]{32}$/i.test(requestId)) {
        continue;
      }
      const usage = this.readJson(line, 'usage: ');
      if (!usage) {
        continue;
      }
      const total = num(usage.totalTokens ?? usage.total_tokens);
      const input = num(usage.inputTokens ?? usage.input_tokens);
      const output = num(usage.outputTokens ?? usage.output_tokens);
      if (total <= 0 && input <= 0 && output <= 0) {
        continue;
      }
      out.push({
        ts: this.readTimestamp(line),
        requestId,
        model: undefined,
        inputTokens: input || Math.max(0, total - output),
        outputTokens: output,
        cachedTokens: num(usage.cacheTokens ?? usage.cachedTokens ?? usage.cacheReadInputTokens),
        totalTokens: total || input + output,
        source: 'vscode-log'
      });
    }
    return out;
  }

  /** 从字段标记后截取固定长度的值（requestId 为 32 位十六进制）。 */
  private readField(line: string, marker: string, length: number): string {
    const at = line.indexOf(marker);
    if (at < 0) {
      return '';
    }
    return line.slice(at + marker.length, at + marker.length + length).trim();
  }

  /** 提取 usage: 之后的 JSON 对象，按花括号配对截取，避免贪婪匹配到后续字段。 */
  private readJson(line: string, marker: string): Record<string, any> | undefined {
    const at = line.indexOf(marker);
    if (at < 0) {
      return undefined;
    }
    const start = line.indexOf('{', at + marker.length);
    if (start < 0) {
      return undefined;
    }
    let depth = 0;
    for (let i = start; i < line.length; i++) {
      const ch = line[i];
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(line.slice(start, i + 1));
            return parsed && typeof parsed === 'object' ? parsed : undefined;
          } catch {
            return undefined;
          }
        }
      }
    }
    return undefined;
  }

  /** 解析行首形如 [2026/12/18 10:13:16.439] 的时间戳。 */
  private readTimestamp(line: string): number {
    const match = line.match(/^\[(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
    if (!match) {
      return 0;
    }
    return new Date(
      Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6])
    ).getTime();
  }

  private async listFiles(dir: string): Promise<string[]> {
    const result: string[] = [];
    const walk = async (current: string, depth: number): Promise<void> => {
      if (depth > 3 || result.length >= MAX_FILES) {
        return;
      }
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (result.length >= MAX_FILES) {
          break;
        }
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.log')) {
          result.push(full);
        }
      }
    };
    await walk(dir, 0);
    return result;
  }
}
