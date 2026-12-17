import type { BillingRow, CreditPackage, CreditSummary, ErrorCode, ExtensionSettings, SourceHealth } from './types';
import type { CredentialManager } from './credentials';
import type { Credentials } from './types';
import type { SafeLogger } from './logger';

const BASE = 'https://www.workbuddy.cn';
const PATH_SUMMARY = '/billing/meter/get-user-resource-summary';
const PATH_RESOURCE = '/v2/billing/meter/get-user-resource';
const PATH_BILLING = '/billing/meter/get-user-request-usage';
const PATH_REFRESH = '/v2/plugin/auth/token/refresh';

const REMAINING_KEYS = [
  'TotalCredits', 'totalCredits', 'remainingCredits', 'availableCredits', 'remainingCredit', 'availableCredit',
  'creditBalance', 'usableCredits', 'remaining', 'balance', 'available', 'leftCredits'
];
const TOTAL_KEYS = ['CycleTotalCapacity', 'totalCredits', 'totalCredit', 'creditsTotal', 'totalQuota', 'quota', 'capacity', 'total'];
const USED_KEYS = ['CycleUsedCapacity', 'usedCredits', 'consumedCredits', 'usedCredit', 'usedQuota', 'spentCredits', 'used'];

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function deepFind(node: unknown, keys: string[], maxDepth = 7): unknown {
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
        if (item[key] !== undefined && item[key] !== null && item[key] !== '') {
          return item[key];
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

/** 服务端要求 YYYY-MM-DD HH:mm:ss 本地时间字符串，且按秒推进游标。 */
function fmtLocal(value: number | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parseLocalTime(value: unknown): number {
  if (typeof value === 'number') {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== 'string') {
    return 0;
  }
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (match) {
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])).getTime();
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function atPath(root: unknown, dotPath: string): unknown {
  if (!dotPath) {
    return undefined;
  }
  let node: any = root;
  for (const part of dotPath.split('.')) {
    if (!isObject(node) || !(part in node)) {
      return undefined;
    }
    node = node[part];
  }
  return node;
}

function findPackageArrays(node: unknown, depth = 0, out: any[][] = []): any[][] {
  if (depth > 7 || !isObject(node)) {
    return out;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value) && value.some((item) => isObject(item))) {
      out.push(value);
    } else if (isObject(value) || Array.isArray(value)) {
      findPackageArrays(value, depth + 1, out);
    }
  }
  return out;
}

export interface ApiCollectResult {
  credits?: CreditSummary;
  billing: BillingRow[];
  health: SourceHealthAlias;
}

// 避免 types 与此处命名冲突的局部别名
type SourceHealthAlias = import('./types').SourceHealth;

/** 调用官方 Web 接口获取积分余额、套餐与账单明细。接口非公开文档，字段漂移需靠配置项兜底。 */
export class WorkbuddyApiProvider {
  private readonly base = BASE;

  constructor(
    private readonly credentials: CredentialManagerAlias,
    private readonly logger: SafeLoggerAlias
  ) {}

  async collect(settings: ExtensionSettings): Promise<ApiCollectResult> {
    const cred = await this.credentials.get(settings);
    if (!cred) {
      return {
        billing: [],
        health: {
          key: 'api',
          ok: false,
          code: 'AUTH_REQUIRED',
          message: settings.credentialSource === 'none'
            ? '已关闭 API 凭据访问（credentialSource=none）'
            : '未找到可用凭据。请运行 “WorkBuddy Usage: 设置 API 凭据” 或切换 credentialSource=localSnapshot。',
          checkedAt: Date.now()
        }
      };
    }

    try {
      const summaryRaw = await this.postJson(PATH_SUMMARY, {}, cred, settings);
      const credits = this.parseSummary(summaryRaw, settings);
      if (credits) {
        const expiries = await this.fetchPackageExpiries(cred, settings);
        for (const pkg of credits.packages) {
          const found = expiries.get(pkg.name) ?? expiries.get(pkg.code ?? '');
          if (found) {
            pkg.expireAt = found;
          }
        }
      }
      const billing = await this.fetchBilling(cred, settings);
      return {
        credits,
        billing,
        health: {
          key: 'api',
          ok: true,
          message: `余额与账单读取成功（账单 ${billing.length} 条）`,
          checkedAt: Date.now()
        }
      };
    } catch (err) {
      const classified = this.classify(err);
      this.logger.warn(`API 采集失败：${classified.message}`);
      return {
        billing: [],
        health: { key: 'api', ok: false, code: classified.code, message: classified.message, checkedAt: Date.now() }
      };
    }
  }

  private async postJson(
    route: string,
    body: unknown,
    cred: Credentials,
    settings: ExtensionSettings,
    extra: Record<string, string> = {},
    retry = true
  ): Promise<unknown> {
    const response = await fetch(`${this.base}${route}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cred.accessToken}`,
        'X-User-Id': cred.uid,
        'X-Client-Platform': 'web',
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'Origin': BASE,
        'Referer': `${BASE}/profile/plans-usage`,
        ...extra
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(settings.requestTimeoutMs)
    });

    if ((response.status === 401 || response.status === 403) && retry && cred.refreshToken) {
      const refreshed = await this.refreshToken(cred, settings);
      if (refreshed) {
        const next = { ...cred, accessToken: refreshed };
        await this.credentials.updateAccessToken(refreshed);
        return this.postJson(route, body, next, settings, extra, false);
      }
    }
    if (!response.ok) {
      throw new HttpError(response.status, `接口 ${route} 返回 HTTP ${response.status}`);
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`接口 ${route} 返回的不是 JSON`);
    }
  }

  private async refreshToken(cred: Credentials, settings: ExtensionSettings): Promise<string | undefined> {
    try {
      const response = await fetch(`${this.base}${PATH_REFRESH}`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cred.accessToken}`,
          'X-User-Id': cred.uid,
          'X-Client-Platform': 'web',
          'Content-Type': 'application/json',
          'X-Refresh-Token': cred.refreshToken ?? '',
          'X-Auth-Refresh-Source': 'plugin'
        },
        body: '{}',
        signal: AbortSignal.timeout(settings.requestTimeoutMs)
      });
      if (!response.ok) {
        return undefined;
      }
      const json: any = await response.json();
      const token = deepFind(json, ['accessToken', 'access_token', 'token']);
      return typeof token === 'string' && token.length > 8 ? token : undefined;
    } catch {
      return undefined;
    }
  }

  private parseSummary(raw: unknown, settings: ExtensionSettings): CreditSummary | undefined {
    const data: any = (raw as any)?.data ?? raw;
    const overrideOrFind = (pathValue: string, patterns: string[]): unknown => {
      const byPath = pathValue ? atPath(raw, pathValue) : undefined;
      return byPath !== undefined ? byPath : deepFind(data, patterns);
    };

    // 实测响应：data.TotalCredits 是“剩余总额”（字符串），CreditGroups 是分组明细。
    const remaining = num(overrideOrFind(settings.apiRemainingPath, REMAINING_KEYS));
    const groups: any[] = Array.isArray(data?.CreditGroups) ? data.CreditGroups : [];
    const packagesRaw: any[] = Array.isArray(data?.Packages) ? data.Packages : groups;

    let usedFromGroups = 0;
    let totalFromGroups = 0;
    for (const group of groups) {
      usedFromGroups += num(group?.CycleUsedCapacity);
      totalFromGroups += num(group?.CycleTotalCapacity);
    }
    const usedOverride = settings.apiUsedPath ? num(atPath(raw, settings.apiUsedPath)) : 0;
    const used = usedOverride || usedFromGroups || num(deepFind(data, USED_KEYS)) || 0;
    const totalOverride = settings.apiTotalPath ? num(atPath(raw, settings.apiTotalPath)) : 0;
    const total = totalOverride || totalFromGroups || remaining + used;

    if (!total && !remaining && !used) {
      this.logger.warn('余额接口未识别到积分字段。请设置 workbuddyUsage.apiRemainingPath / apiTotalPath。');
      return undefined;
    }

    const packages: CreditPackageAlias[] = [];
    const seen = new Set<string>();
    for (const item of packagesRaw) {
      if (!isObject(item)) {
        continue;
      }
      const remain = num(item.CycleRemainCapacity ?? item.remaining ?? item.remain ?? item.available ?? item.balance ?? item.credit);
      const packTotal = num(item.CycleTotalCapacity ?? item.total ?? item.amount ?? item.creditTotal ?? item.grantAmount);
      const name = String(item.Name ?? item.name ?? item.PackageCode ?? item.packageName ?? item.title ?? '资源包');
      if ((!remain && !packTotal) || seen.has(name)) {
        continue;
      }
      seen.add(name);
      const rawExpire = deepFind(item, ['expireTime', 'expiryTime', 'endTime', 'expireAt', 'validUntil']);
      const expireAt = rawExpire ? parseLocalTime(rawExpire) || undefined : undefined;
      const kindText = String(item.Kind ?? item.kind ?? item.type ?? item.packageType ?? name).toLowerCase();
      const kind: CreditPackageAlias['kind'] = /paid|buy|加量|购买/.test(kindText)
        ? 'paid'
        : /free|daily|免费|签到/.test(kindText)
          ? 'free'
          : /bonus|gift|赠送/.test(kindText)
            ? 'gift'
            : /base|basic|基础|体验|plan/.test(kindText)
              ? 'base'
              : 'other';
      const code = String(item.PackageCode ?? item.packageCode ?? '');
      packages.push({ name, code, remaining: remain, total: packTotal, expireAt, kind });
    }

    return {
      remaining,
      total,
      used,
      percent: total > 0 ? Math.min(100, (used / total) * 100) : 0,
      packages: packages.slice(0, 30),
      updatedAt: Date.now()
    };
  }

  /**
   * 读取套餐到期/下次刷新时间。按 PackageCode + PackageName 映射。
   * 单个账户可能拆成多条记录，取最晚的 CycleEndTime（下次刷新）与 ExpiredTime（彻底到期）。
   */
  private async fetchPackageExpiries(cred: Credentials, settings: ExtensionSettings): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    try {
      const json: any = await this.postJson(PATH_RESOURCE, {}, cred, settings);
      const accounts: any[] = json?.data?.Response?.Data?.Accounts ?? json?.data?.Accounts ?? [];
      for (const acc of accounts) {
        if (!isObject(acc)) {
          continue;
        }
        const code = String(acc.PackageCode ?? '');
        const name = String(acc.PackageName ?? '');
        const rawExpire = deepFind(acc, ['CycleEndTime', 'ExpiredTime', 'DeductionEndTime']);
        const expireAt = parseLocalTime(rawExpire);
        if (!expireAt) {
          continue;
        }
        for (const key of [code, name]) {
          if (!key) {
            continue;
          }
          const prev = result.get(key);
          if (!prev || expireAt > prev) {
            result.set(key, expireAt);
          }
        }
      }
    } catch (err) {
      this.logger.warn(`套餐到期时间读取失败（不影响积分余额）：${err instanceof Error ? err.message : '未知错误'}`);
    }
    return result;
  }

  private async fetchBilling(cred: Credentials, settings: ExtensionSettings): Promise<BillingRow[]> {
    const rows = new Map<string, BillingRow>();
    const windowMs = 30 * 24 * 60 * 60 * 1000;
    const totalDays = settings.scanDays > 0 ? Math.min(settings.scanDays, 365) : 90;
    const end = Date.now();
    const start = end - totalDays * 24 * 60 * 60 * 1000;

    let windowStart = start;
    while (windowStart < end) {
      const windowEnd = Math.min(end, windowStart + windowMs);
      let cursor = windowStart;
      for (let round = 0; round < 100; round++) {
        const startTime = fmtLocal(cursor);
        const endTime = fmtLocal(windowEnd);
        const json: any = await this.postJson(PATH_BILLING, {
          startTime,
          endTime,
          pageNum: 1,
          pageSize: 3000
        }, cred, settings);
        const list = this.extractBillingRows(json);
        if (list.length === 0) {
          break;
        }
        let maxTime = cursor;
        for (const row of list) {
          rows.set(row.requestId || `${row.requestTime}-${row.model}-${row.credit}`, row);
          if (row.requestTime > maxTime) {
            maxTime = row.requestTime;
          }
        }
        if (maxTime <= cursor) {
          break;
        }
        const nextStart = fmtLocal(maxTime);
        if (nextStart === startTime) {
          break;
        }
        cursor = maxTime;
        if (cursor >= windowEnd) {
          break;
        }
      }
      windowStart = windowEnd + 1000;
    }
    return [...rows.values()].sort((a, b) => b.requestTime - a.requestTime);
  }

  /** 只保留白名单字段：请求正文 input 一律丢弃，不写盘、不展示。 */
  private extractBillingRows(json: any): BillingRow[] {
    const arrays = findPackageArrays(json);
    const list = arrays.find((arr) => arr.some((item) => isObject(item) && ('requestId' in item || 'credit' in item || 'requestTime' in item)));
    if (!list) {
      return [];
    }
    const out: BillingRow[] = [];
    for (const item of list) {
      if (!isObject(item)) {
        continue;
      }
      const requestTimeRaw = deepFind(item, ['requestTime', 'timestamp', 'createTime']);
      const requestTime = parseLocalTime(requestTimeRaw);
      const creditRaw = deepFind(item, ['credit', 'credits', 'consumeCredit', 'cost']);
      const credit = num(creditRaw);
      out.push({
        requestId: String(deepFind(item, ['requestId', 'conversationRequestId']) ?? ''),
        credit,
        model: String(deepFind(item, ['model', 'modelName', 'requestModelName']) ?? 'unknown'),
        client: String(deepFind(item, ['client', 'clientType', 'platform']) ?? ''),
        requestTime: Number.isFinite(requestTime) ? requestTime : 0
      });
    }
    return out.filter((row) => row.requestTime > 0 || row.credit > 0);
  }

  private classify(err: unknown): { code: SourceHealthAlias['code']; message: string } {
    if (err instanceof HttpError) {
      if (err.status === 401 || err.status === 403) {
        return { code: 'AUTH_EXPIRED', message: '凭据已失效或令牌刷新失败。请重新运行“设置 API 凭据”。' };
      }
      if (err.status === 429) {
        return { code: 'RATE_LIMITED', message: '官方接口限流（429）。请增大刷新间隔后重试。' };
      }
      return { code: 'API_ERROR', message: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/abort|timeout|fetch failed|network/i.test(message)) {
      return { code: 'NETWORK_ERROR', message: `网络请求失败：${message}。本地数据源仍可正常使用。` };
    }
    return { code: 'API_ERROR', message };
  }
}

type CredentialManagerAlias = import('./credentials').CredentialManager;
type SafeLoggerAlias = import('./logger').SafeLogger;
type CreditPackageAlias = import('./types').CreditPackage;
