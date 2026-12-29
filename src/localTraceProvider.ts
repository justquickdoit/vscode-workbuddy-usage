import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExtensionSettings, SourceHealth, UsageRecord } from './types';
import type { SafeLogger } from './logger';

const WATERMARK_KEY = 'workbuddyUsage.watermarks.v1';
const MAX_FILES = 2000;
const MAX_PENDING_BYTES = 2 * 1024 * 1024;

function num(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return 0;
}

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 广度优先查找第一个非空字段，限制深度，避免扫描到 prompt 正文。 */
function deepFind(node: unknown, keys: string[], maxDepth = 6): unknown {
  if (!isObject(node)) {
    return undefined;
  }
  let frontier: unknown[] = [node];
  for (let depth = 0; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: unknown[] = [];
    for (const item of frontier) {
      if (!isObject(item)) {
        continue;
      }
      for (const key of keys) {
        const value = item[key];
        if (value !== undefined && value !== null && value !== '') {
          return value;
        }
      }
      for (const value of Object.values(item)) {
        if (isObject(value) || Array.isArray(value)) {
          next.push(value);
        }
      }
    }
    frontier = next;
  }
  return undefined;
}

/**
 * 是否存在“非零”的 token 数值字段。
 * trace_start / trace_end 等元数据记录带 totalTokens=0，属于正常零用量，不算字段漂移。
 */
function hasNonZeroToken(node: unknown, maxDepth = 6): boolean {
  let frontier: unknown[] = [node];
  for (let depth = 0; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: unknown[] = [];
    for (const item of frontier) {
      if (!isObject(item)) {
        continue;
      }
      for (const [key, value] of Object.entries(item)) {
        // 只认真正的计费用量字段；contextTokens 等上下文占用指标不算。
        if (/^(total)?(input|output|total|prompt|completion|cached|cacheRead)_?tokens?$/i.test(key) && num(value) > 0) {
          return true;
        }
        if (isObject(value) || Array.isArray(value)) {
          next.push(value);
        }
      }
    }
    frontier = next;
  }
  return false;
}

/** 找到所有“看起来像 usage”的对象；随后只保留最内层，避免父子对象重复计数。 */
function findUsageCandidates(node: unknown, depth = 0, out: Record<string, any>[] = []): Record<string, any>[] {
  if (!isObject(node) || depth > 6) {
    return out;
  }
  const input = num(node.totalInputTokens ?? node.inputTokens ?? node.input_tokens ?? node.promptTokens ?? node.prompt_tokens);
  const output = num(node.totalOutputTokens ?? node.outputTokens ?? node.output_tokens ?? node.completionTokens ?? node.completion_tokens);
  const total = num(node.totalTokens ?? node.total_tokens ?? node.total);
  if (input > 0 || output > 0 || total > 0) {
    out.push(node);
  }
  for (const value of Object.values(node)) {
    if (isObject(value) || Array.isArray(value)) {
      findUsageCandidates(value, depth + 1, out);
    }
  }
  return out;
}

function isDescendant(parent: Record<string, any>, child: Record<string, any>, depth = 0): boolean {
  if (depth > 6 || !isObject(parent)) {
    return false;
  }
  for (const value of Object.values(parent)) {
    if (value === child) {
      return true;
    }
    if ((isObject(value) || Array.isArray(value)) && isDescendant(value as Record<string, any>, child, depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * 同一行 jsonl 常同时包含 providerData.rawUsage、providerData.usage、message.usage 三份等价用量，
 * 它们互不为祖先，仅过滤父子关系会保留三份，导致 Token 与请求数约 3 倍虚高。按签名合并。
 */
function candidateSignature(root: unknown, candidate: Record<string, any>): string {
  const ts = readTimestamp(root, candidate);
  const requestId = readString(root, candidate, ['conversationRequestId', 'requestId', 'request_id', 'traceId', 'apiRequestId']) ?? '';
  const input = num(candidate.totalInputTokens ?? candidate.inputTokens ?? candidate.input_tokens ?? candidate.promptTokens ?? candidate.prompt_tokens);
  const output = num(candidate.totalOutputTokens ?? candidate.outputTokens ?? candidate.output_tokens ?? candidate.completionTokens ?? candidate.completion_tokens);
  const total = num(candidate.totalTokens ?? candidate.total_tokens ?? candidate.total) || input + output;
  return `${requestId}|${ts}|${input}|${output}|${total}`;
}

function readCached(candidate: Record<string, any>): number {
  const direct = num(
    candidate.totalCachedTokens ??
      candidate.cachedTokens ??
      candidate.cached_tokens ??
      candidate.cacheReadInputTokens ??
      candidate.cache_read_input_tokens
  );
  if (direct > 0) {
    return direct;
  }
  const details = candidate.inputTokensDetails ?? candidate.input_tokens_details ?? candidate.prompt_tokens_details;
  if (Array.isArray(details)) {
    return details.reduce((sum: number, item: any) => sum + num(item?.cached_tokens ?? item?.cache_read_input_tokens), 0);
  }
  if (isObject(details)) {
    return num(details.cached_tokens ?? details.cache_read_input_tokens);
  }
  return 0;
}

function readTimestamp(root: unknown, candidate: Record<string, any>): number {
  const raw = deepFind(candidate, ['timestamp', 'requestTime', 'startTime', 'trace_start']) ??
    deepFind(root, ['timestamp', 'requestTime', 'startTime', 'trace_start', 'createdAt', 'time']);
  if (typeof raw === 'number') {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) {
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }
  }
  return 0;
}

function readString(root: unknown, candidate: Record<string, any>, keys: string[]): string | undefined {
  const value = deepFind(candidate, keys) ?? deepFind(root, keys);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export interface LocalCollectResult {
  records: UsageRecord[];
  health: SourceHealth;
}

/**
 * 只读扫描本地 trace / 会话 jsonl。
 * - 按文件大小 + mtime 缓存解析结果：文件未变时复用，变更后全量重解析，保证每次返回全量数据。
 * - 只提取 usage / 模型 / 时间 / requestId 白名单字段，不读取也不保存提问正文。
 */
export class LocalTraceProvider {
  private readonly fileCache = new Map<string, { size: number; mtimeMs: number; records: UsageRecord[] }>();

  constructor(
    private readonly state: vscode.Memento,
    private readonly logger: SafeLogger
  ) {}

  async collect(settings: ExtensionSettings, reset = false): Promise<LocalCollectResult> {
    if (reset) {
      this.fileCache.clear();
      await this.state.update(WATERMARK_KEY, {});
    }
    const cutoff = settings.scanDays > 0 ? Date.now() - settings.scanDays * 24 * 60 * 60 * 1000 : 0;

    const targets: Array<{ dir: string; kind: 'trace' | 'projects' | 'cli-projects' }> = [
      { dir: settings.traceDir, kind: 'trace' }
    ];
    if (settings.scanProjects) {
      targets.push({ dir: settings.projectsDir, kind: 'projects' });
    }
    if (settings.scanCliProjects) {
      targets.push({ dir: settings.cliProjectsDir, kind: 'cli-projects' });
    }

    const files: Array<{ file: string; kind: 'trace' | 'projects' | 'cli-projects' }> = [];
    const missing: string[] = [];
    for (const target of targets) {
      try {
        await fs.access(target.dir);
      } catch {
        missing.push(target.dir);
        continue;
      }
      const listed = await this.listFiles(target.dir, target.kind);
      files.push(...listed.map((file) => ({ file, kind: target.kind })));
    }

    const records: UsageRecord[] = [];
    const seen = new Set<string>();
    let linesRead = 0;
    let suspectLines = 0;
    let parseErrors = 0;
    let reused = 0;

    for (const { file, kind } of files.slice(0, MAX_FILES)) {
      try {
        const stat = await fs.stat(file);
        if (cutoff > 0 && stat.mtimeMs < cutoff) {
          continue;
        }
        const cached = this.fileCache.get(file);
        let fileRecords: UsageRecord[];
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          fileRecords = cached.records;
          reused++;
        } else {
          const { lines } = await this.readNewBytes(file, 0);
          linesRead += lines.length;
          fileRecords = [];
          for (const line of lines) {
            if (!line) {
              continue;
            }
            try {
              const root = JSON.parse(line);
              const allCandidates = findUsageCandidates(root);
              const innermost = allCandidates.filter(
                (candidate) => !allCandidates.some((other) => other !== candidate && isDescendant(candidate, other))
              );
              const distinct = new Map<string, Record<string, any>>();
              for (const candidate of innermost) {
                const sig = candidateSignature(root, candidate);
                if (!distinct.has(sig)) {
                  distinct.set(sig, candidate);
                }
              }
              const candidates = [...distinct.values()];
              if (candidates.length === 0) {
                // 仅当存在非零 token 值却没解析出用量时，才算真正的字段漂移。
                // trace_start/trace_end 的 totalTokens=0 属正常元数据，忽略。
                if (hasNonZeroToken(root)) {
                  suspectLines++;
                }
                continue;
              }
              for (const candidate of candidates) {
                const record = this.toRecord(root, candidate, kind, path.basename(path.dirname(file)));
                if (!record) {
                  suspectLines++;
                  continue;
                }
                fileRecords.push(record);
              }
            } catch {
              parseErrors++;
            }
          }
          this.fileCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, records: fileRecords });
        }
        for (const record of fileRecords) {
          const key = `${record.requestId ?? ''}|${record.ts}|${record.model ?? ''}|${record.totalTokens}|${record.sessionId ?? ''}`;
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          records.push(record);
        }
      } catch (err) {
        this.logger.warn(`读取本地文件失败 ${file}：${err instanceof Error ? err.message : '未知错误'}`);
      }
    }

    let ok = files.length > 0 && missing.length < targets.length;
    let message = `扫描 ${files.length} 个文件（${reused} 个复用缓存），提取 ${records.length} 条用量记录`;
    let code: SourceHealth['code'];
    if (files.length === 0) {
      ok = false;
      message = `未找到本地用量文件（trace: ${settings.traceDir}）`;
      code = 'NO_DATA_SOURCE';
    } else if (suspectLines > 5 && suspectLines > Math.max(1, linesRead * 0.1)) {
      ok = false;
      message += `；${suspectLines} 行出现 token/usage 字段但无法解析，疑似 WorkBuddy 升级导致字段漂移，请检查输出面板`;
      code = 'PARSE_DRIFT';
    } else if (parseErrors > 0) {
      message += `；跳过 ${parseErrors} 行损坏 JSON`;
    }

    return { records, health: { key: 'local', ok, message, code, checkedAt: Date.now() } };
  }

  private toRecord(
    root: unknown,
    candidate: Record<string, any>,
    kind: 'trace' | 'projects' | 'cli-projects',
    sessionId: string
  ): UsageRecord | undefined {
    const input = num(candidate.totalInputTokens ?? candidate.inputTokens ?? candidate.input_tokens ?? candidate.promptTokens ?? candidate.prompt_tokens);
    const output = num(candidate.totalOutputTokens ?? candidate.outputTokens ?? candidate.output_tokens ?? candidate.completionTokens ?? candidate.completion_tokens);
    const cached = readCached(candidate);
    const total = num(candidate.totalTokens ?? candidate.total_tokens ?? candidate.total) || input + output;
    if (total <= 0) {
      return undefined;
    }
    const ts = readTimestamp(root, candidate);
    const model = readString(root, candidate, ['model', 'modelName', 'model_name', 'modelId', 'requestModelName', 'deployment']);
    const requestId = readString(root, candidate, ['conversationRequestId', 'requestId', 'request_id', 'traceId', 'apiRequestId']);
    const recordSession = readString(root, candidate, ['sessionId', 'session_id', 'conversationId', 'workspaceId']) ?? sessionId;
    return {
      ts,
      requestId,
      model,
      sessionId: recordSession,
      inputTokens: Math.max(input, total - output),
      outputTokens: output,
      cachedTokens: Math.min(cached, input || total),
      totalTokens: total,
      source: kind
    };
  }

  private async listFiles(dir: string, kind: 'trace' | 'projects' | 'cli-projects'): Promise<string[]> {
    const result: string[] = [];
    const walk = async (current: string, depth: number): Promise<void> => {
      if (depth > 4 || result.length >= MAX_FILES) {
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
        } else if (entry.isFile()) {
          const match = kind === 'trace'
            ? /^trace_.*\.(jsonl|json)$/.test(entry.name)
            : entry.name.endsWith('.jsonl');
          if (match) {
            result.push(full);
          }
        }
      }
    };
    await walk(dir, 0);
    return result;
  }

  /** 从 offset 开始读取新增字节；末尾未换行的半行留到下次再读。 */
  private async readNewBytes(file: string, startOffset: number): Promise<{ lines: string[]; nextOffset: number }> {
    const handle = await fs.open(file, 'r');
    const lines: string[] = [];
    let offset = startOffset;
    let pending = Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    try {
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        if (bytesRead === 0) {
          break;
        }
        offset += bytesRead;
        pending = pending.length === 0 ? Buffer.from(buffer.subarray(0, bytesRead)) : Buffer.concat([pending, buffer.subarray(0, bytesRead)]);

        let newline = pending.indexOf(0x0A);
        while (newline !== -1) {
          lines.push(pending.subarray(0, newline).toString('utf8').trim());
          pending = pending.subarray(newline + 1);
          newline = pending.indexOf(0x0A);
        }
        if (pending.length > MAX_PENDING_BYTES) {
          this.logger.warn(`文件 ${path.basename(file)} 存在超长无换行记录，已跳过该段。`);
          pending = Buffer.alloc(0);
        }
      }
    } finally {
      await handle.close();
    }
    const absoluteRead = offset - startOffset;
    const nextOffset = Math.max(0, startOffset + absoluteRead - pending.length);
    return { lines, nextOffset };
  }
}
