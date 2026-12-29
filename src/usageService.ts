import * as vscode from 'vscode';
import { getSettings } from './config';
import type {
  BillingRow,
  CreditSummary,
  DayBucket,
  RecentRow,
  SourceHealth,
  TodayModelBucket,
  TodayUsage,
  UsageRecord,
  UsageSnapshot,
  UsageTotals
} from './types';
import type { LocalTraceProvider } from './localTraceProvider';
import type { VscodeLogProvider } from './vscodeLogProvider';
import type { WorkbuddyApiProvider } from './apiProvider';
import type { SafeLogger } from './logger';

const SNAPSHOT_KEY = 'workbuddyUsage.lastSnapshot.v1';
const WATERMARK_KEY = 'workbuddyUsage.watermarks.v1';

export class UsageService implements vscode.Disposable {
  private snapshot: UsageSnapshot | undefined;
  private timer: NodeJS.Timeout | undefined;
  private lastRefreshAt: number | undefined;
  private running: Promise<UsageSnapshot> | undefined;
  private failures = 0;
  private readonly emitter = new vscode.EventEmitter<UsageSnapshot>();
  private readonly focusSubscription: vscode.Disposable;

  readonly onDidUpdate = this.emitter.event;

  constructor(
    private readonly local: LocalTraceProvider,
    private readonly vscodeLogs: VscodeLogProvider,
    private readonly api: WorkbuddyApiProvider,
    private readonly state: vscode.Memento,
    private readonly logger: SafeLogger
  ) {
    // 窗口重新获得焦点时按“到期即刷”补刷，而不是重新等待一个完整周期。
    this.focusSubscription = vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        this.onWindowFocused();
      }
    });
  }

  start(): void {
    const cached = this.state.get<UsageSnapshot>(SNAPSHOT_KEY);
    if (cached) {
      this.snapshot = cached;
      this.lastRefreshAt = cached.generatedAt;
      this.emitter.fire(cached);
    }
    this.schedule();
  }

  getSnapshot(): UsageSnapshot | undefined {
    return this.snapshot;
  }

  refresh(reason: 'auto' | 'manual'): Promise<UsageSnapshot> {
    if (this.running) {
      return this.running;
    }
    this.running = this.doRefresh(reason).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async clearCache(): Promise<void> {
    await Promise.all([
      this.state.update(SNAPSHOT_KEY, undefined),
      this.state.update(WATERMARK_KEY, {})
    ]);
    this.snapshot = undefined;
    this.vscodeLogs.reset();
    await this.refresh('manual');
  }

  private async doRefresh(reason: 'auto' | 'manual'): Promise<UsageSnapshot> {
    const settings = getSettings();
    const stamp = Date.now();
    const records: UsageRecord[] = [];
    const billing: BillingRow[] = [];
    const health: SourceHealth[] = [];
    let credits: CreditSummary | undefined;

    if (settings.mode === 'local' || settings.mode === 'hybrid') {
      const local = await this.local.collect(settings);
      records.push(...local.records);
      health.push(local.health);
    }
    if (settings.mode === 'api' || settings.mode === 'hybrid') {
      const api = await this.api.collect(settings);
      billing.push(...api.billing);
      credits = api.credits;
      health.push(api.health);
    }
    if (settings.scanVscodeLogs && (settings.mode === 'local' || settings.mode === 'hybrid')) {
      const logs = await this.vscodeLogs.collect(settings);
      if (logs.records.length > 0) {
        // 账单接口带模型名，日志只有 requestId；按 requestId 回填，保证「最近请求」显示正确模型。
        const modelById = new Map(billing.filter((r) => r.requestId).map((r) => [r.requestId, r.model] as const));
        for (const record of logs.records) {
          const model = record.requestId ? modelById.get(record.requestId) : undefined;
          if (model && model !== 'unknown') {
            record.model = model;
          }
        }
      }
      records.push(...logs.records);
      health.push(logs.health);
    }

    const snapshot = this.aggregate(records, billing, credits, health, settings.mode, settings.scanDays, settings.maxRecentRows, stamp);
    this.snapshot = snapshot;
    await this.state.update(SNAPSHOT_KEY, snapshot);

    if (health.every((h) => h.ok)) {
      this.failures = 0;
    } else if (reason === 'auto') {
      this.failures++;
    }
    this.logger.info(
      `刷新完成（${reason}）：token=${snapshot.totals.totalTokens}，积分剩余=${credits?.remaining ?? 'N/A'}，数据源异常=${health.filter((h) => !h.ok).length}`
    );
    this.emitter.fire(snapshot);
    this.lastRefreshAt = Date.now();
    this.schedule();
    return snapshot;
  }

  private aggregate(
    records: UsageRecord[],
    billing: BillingRow[],
    creditsInput: CreditSummary | undefined,
    health: SourceHealth[],
    mode: UsageSnapshot['mode'],
    scanDays: number,
    maxRecentRows: number,
    stamp: number
  ): UsageSnapshot {
    const cutoff = scanDays > 0 ? stamp - scanDays * 24 * 60 * 60 * 1000 : 0;
    const inRange = records.filter((r) => !cutoff || r.ts >= cutoff);

    const totals: UsageTotals = inRange.reduce(
      (acc, r) => {
        acc.inputTokens += r.inputTokens;
        acc.outputTokens += r.outputTokens;
        acc.cachedTokens += r.cachedTokens;
        acc.totalTokens += r.totalTokens;
        acc.calls += 1;
        return acc;
      },
      { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 }
    );

    const dayMap = new Map<string, DayBucket>();
    const ensureDay = (date: string): DayBucket => {
      let bucket = dayMap.get(date);
      if (!bucket) {
        bucket = { date, tokens: 0, input: 0, output: 0, cached: 0, calls: 0, credit: 0 };
        dayMap.set(date, bucket);
      }
      return bucket;
    };
    const dateKey = (ts: number): string => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    for (const r of inRange) {
      const bucket = ensureDay(dateKey(r.ts));
      bucket.tokens += r.totalTokens;
      bucket.input += r.inputTokens;
      bucket.output += r.outputTokens;
      bucket.cached += r.cachedTokens;
      bucket.calls += 1;
    }
    const billingInRange = billing.filter((r) => !cutoff || r.requestTime >= cutoff);
    const billingTotal = billingInRange.reduce((sum, r) => sum + r.credit, 0);
    for (const r of billingInRange) {
      ensureDay(dateKey(r.requestTime)).credit += r.credit;
    }

    // 今日（本机时区）维度：按日桶取今天，积分来自账单、Token 来自本地记录。
    const todayKey = dateKey(stamp);
    const todayBucket = dayMap.get(todayKey);

    // 今日按模型聚合：积分来自今日账单行，Token/请求数来自今日本地记录，按模型名合并。
    const todayByModel = new Map<string, TodayModelBucket>();
    const ensureTodayModel = (model: string) => {
      const key = model || 'unknown';
      let item = todayByModel.get(key);
      if (!item) {
        item = { model: key, credit: 0, tokens: 0, calls: 0 };
        todayByModel.set(key, item);
      }
      return item;
    };
    for (const r of inRange) {
      if (dateKey(r.ts) !== todayKey) continue;
      const item = ensureTodayModel(r.model || 'unknown');
      item.tokens += r.totalTokens;
      item.calls += 1;
    }
    for (const r of billingInRange) {
      if (dateKey(r.requestTime) !== todayKey) continue;
      ensureTodayModel(r.model || 'unknown').credit += r.credit;
    }

    const today: TodayUsage = {
      credit: todayBucket?.credit ?? 0,
      tokens: todayBucket?.tokens ?? 0,
      input: todayBucket?.input ?? 0,
      output: todayBucket?.output ?? 0,
      calls: todayBucket?.calls ?? 0,
      byModel: [...todayByModel.values()].sort((a, b) => (b.credit - a.credit) || (b.tokens - a.tokens))
    };

    const modelMap = new Map<string, { tokens: number; calls: number }>();
    for (const r of inRange) {
      const key = r.model || 'unknown';
      const item = modelMap.get(key) ?? { tokens: 0, calls: 0 };
      item.tokens += r.totalTokens;
      item.calls += 1;
      modelMap.set(key, item);
    }
    const byModel = [...modelMap.entries()]
      .map(([model, value]) => ({ model, ...value }))
      .sort((a, b) => b.tokens - a.tokens);

    const recentMap = new Map<string, RecentRow>();
    const localByRequestId = new Map<string, RecentRow>();
    for (const r of inRange) {
      const key = r.requestId ? `local|${r.requestId}` : `local|${r.ts}-${r.model}-${r.totalTokens}`;
      const row: RecentRow = {
        time: r.ts,
        requestId: r.requestId ?? '',
        model: r.model ?? 'unknown',
        tokens: r.totalTokens,
        source: r.source
      };
      const prev = recentMap.get(key);
      if (!prev || row.time >= prev.time) {
        recentMap.set(key, row);
      }
      if (r.requestId) {
        const prevById = localByRequestId.get(r.requestId);
        if (!prevById || row.time >= prevById.time) {
          localByRequestId.set(r.requestId, row);
        }
      }
    }
    // 账单同一 requestId 可能对应多条不同时间/积分的分期记录：按 (requestId, requestTime) 分别保留，
    // 本地 Token 只挂到时间最接近的那一条，避免积分被覆盖或 Token 被重复显示。
    const billingByRequestId = new Map<string, BillingRow[]>();
    for (const r of billingInRange) {
      const key = r.requestId
        ? `billing|${r.requestId}|${r.requestTime}`
        : `billing|${r.requestTime}-${r.model}-${r.credit}`;
      recentMap.set(key, {
        time: r.requestTime,
        requestId: r.requestId,
        model: r.model,
        tokens: 0,
        credit: r.credit,
        source: 'billing'
      });
      if (r.requestId) {
        const list = billingByRequestId.get(r.requestId) ?? [];
        list.push(r);
        billingByRequestId.set(r.requestId, list);
      }
    }
    for (const [requestId, rows] of billingByRequestId) {
      const local = localByRequestId.get(requestId);
      if (!local || rows.length === 0) continue;
      let best: BillingRow | undefined;
      let bestDiff = Infinity;
      for (const row of rows) {
        const diff = Math.abs(row.requestTime - local.time);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = row;
        }
      }
      if (!best) continue;
      const target = recentMap.get(`billing|${best.requestId}|${best.requestTime}`);
      if (target) {
        target.tokens = local.tokens;
        if (local.model && local.model !== 'unknown') {
          target.model = local.model;
        }
        target.source = local.source;
      }
      recentMap.delete(`local|${requestId}`);
    }
    const recent = [...recentMap.values()].sort((a, b) => b.time - a.time).slice(0, maxRecentRows);

    let credits = creditsInput;
    if (credits && !credits.used && billingTotal > 0) {
      credits = {
        ...credits,
        used: billingTotal,
        percent: credits.total > 0 ? Math.min(100, (billingTotal / credits.total) * 100) : credits.percent
      };
    }

    return {
      generatedAt: stamp,
      mode,
      credits,
      today,
      totals,
      byDay: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      byModel,
      recent,
      health,
      degraded: health.some((h) => !h.ok)
    };
  }

  private intervalMs(): number {
    const settings = getSettings();
    const base = settings.refreshIntervalSeconds * 1000;
    const backoff = this.failures > 0 ? Math.min(64, 2 ** this.failures) : 1;
    return Math.min(30 * 60 * 1000, base * backoff);
  }

  /** 距下一次自动刷新到期的剩余毫秒数；无历史记录时按完整间隔计。 */
  private remainingMs(): number {
    if (!this.lastRefreshAt) {
      return this.intervalMs();
    }
    return Math.max(0, this.lastRefreshAt + this.intervalMs() - Date.now());
  }

  private schedule(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const settings = getSettings();
    if (!settings.autoRefresh) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.onTimer();
    }, this.remainingMs());
  }

  private async onTimer(): Promise<void> {
    const current = getSettings();
    if (!current.autoRefresh) {
      return;
    }
    if (current.pauseWhenWindowUnfocused && !vscode.window.state.focused) {
      // 窗口不在前台：本次不刷新，也不重排定时器；待重新获得焦点时立即补刷。
      return;
    }
    await this.runAutoRefresh();
  }

  private onWindowFocused(): void {
    const settings = getSettings();
    if (!settings.autoRefresh || !settings.pauseWhenWindowUnfocused) {
      return;
    }
    if (this.remainingMs() <= 0) {
      void this.runAutoRefresh();
    } else {
      this.schedule();
    }
  }

  private async runAutoRefresh(): Promise<void> {
    try {
      await this.refresh('auto');
    } catch (err) {
      this.logger.error('自动刷新异常', err);
    }
    // 成功路径在 doRefresh 内已重排；这里兜底，避免去重或异常导致定时链中断。
    if (!this.timer) {
      this.schedule();
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.focusSubscription.dispose();
    this.emitter.dispose();
  }
}
