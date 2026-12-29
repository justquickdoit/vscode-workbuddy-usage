export type ErrorCode =
  | 'NO_DATA_SOURCE'
  | 'AUTH_REQUIRED'
  | 'AUTH_EXPIRED'
  | 'RATE_LIMITED'
  | 'API_ERROR'
  | 'PARSE_DRIFT'
  | 'NETWORK_ERROR';

export type SourceMode = 'local' | 'api' | 'hybrid';
export type CredentialSource = 'secret' | 'localSnapshot' | 'none';

export interface Credentials {
  uid: string;
  accessToken: string;
  refreshToken?: string;
  source: string;
}

export interface UsageRecord {
  ts: number;
  requestId?: string;
  sessionId?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  source: 'trace' | 'projects' | 'cli-projects' | 'vscode-log';
}

export interface BillingRow {
  requestId: string;
  credit: number;
  model: string;
  client: string;
  requestTime: number;
}

export interface CreditPackage {
  name: string;
  code?: string;
  remaining: number;
  total: number;
  expireAt?: number;
  kind: 'paid' | 'free' | 'base' | 'gift' | 'other';
}

export interface CreditSummary {
  remaining: number;
  total: number;
  used: number;
  percent: number;
  packages: CreditPackage[];
  updatedAt: number;
}

export interface DayBucket {
  date: string;
  tokens: number;
  input: number;
  output: number;
  cached: number;
  calls: number;
  credit: number;
}

export interface ModelBucket {
  model: string;
  tokens: number;
  calls: number;
}

export interface RecentRow {
  time: number;
  requestId: string;
  model: string;
  tokens: number;
  credit?: number;
  source: 'trace' | 'projects' | 'cli-projects' | 'vscode-log' | 'billing';
}

export interface SourceHealth {
  key: string;
  ok: boolean;
  message: string;
  code?: ErrorCode;
  checkedAt: number;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  calls: number;
}

export interface TodayModelBucket {
  model: string;
  credit: number;
  tokens: number;
  calls: number;
}

export interface TodayUsage {
  credit: number;
  tokens: number;
  input: number;
  output: number;
  calls: number;
  byModel: TodayModelBucket[];
}

export interface UsageSnapshot {
  generatedAt: number;
  mode: SourceMode;
  credits?: CreditSummary;
  today: TodayUsage;
  totals: UsageTotals;
  byDay: DayBucket[];
  byModel: ModelBucket[];
  recent: RecentRow[];
  health: SourceHealth[];
  degraded: boolean;
}

/** 每日签到动作结果。 */
export type CheckinAction = 'claimed' | 'already' | 'skipped' | 'error';

/** 猫猫旅行动作结果。 */
export type TravelAction = 'claimed' | 'departed' | 'adopted' | 'traveling' | 'limit' | 'skipped' | 'error';

/** 服务端旅行状态。 */
export type TravelStateCode = 'idle' | 'traveling' | 'arrived' | 'unknown';

export interface CheckinState {
  /** 最后一次成功签到的本地日期 YYYY-MM-DD。 */
  lastDate: string;
  streakDays: number;
  lastCredit: number;
  active: boolean;
  season?: number;
  endTime?: string;
  lastAction: CheckinAction;
  message: string;
  updatedAt: number;
}

export interface TravelState {
  state: TravelStateCode;
  /** 最后一次派发的本地日期 YYYY-MM-DD。 */
  lastDepartDate: string;
  /** 最后一次领取到积分的本地日期 YYYY-MM-DD。 */
  lastClaimDate: string;
  dailyLimitReached: boolean;
  lastCredit: number;
  lastAction: TravelAction;
  message: string;
  updatedAt: number;
}

export interface RewardSnapshot {
  generatedAt: number;
  enabled: { checkin: boolean; travel: boolean };
  /** 下一次自动巡检的计划时间戳（毫秒）。暂停到次日时指向次日恢复时间。 */
  nextCheckAt: number;
  /** 今日福利已全部完成，自动巡检暂停至次日（nextCheckAt 为次日恢复时间）。 */
  pausedUntilTomorrow?: boolean;
  checkin: CheckinState;
  travel: TravelState;
}

export interface ExtensionSettings {
  mode: SourceMode;
  autoRefresh: boolean;
  refreshIntervalSeconds: number;
  refreshCooldownSeconds: number;
  pauseWhenWindowUnfocused: boolean;
  credentialSource: CredentialSource;
  homeDir: string;
  traceDir: string;
  projectsDir: string;
  cliProjectsDir: string;
  scanCliProjects: boolean;
  vscodeLogDir: string;
  scanVscodeLogs: boolean;
  authDir: string;
  scanProjects: boolean;
  scanDays: number;
  statusBarEnabled: boolean;
  statusBarFormat: 'creditsAndTokens' | 'credits' | 'tokens' | 'percent';
  warnCreditsBelow: number;
  warnUsagePercent: number;
  maxRecentRows: number;
  requestTimeoutMs: number;
  apiRemainingPath: string;
  apiTotalPath: string;
  apiUsedPath: string;
  officialUsageUrl: string;
  autoCheckin: boolean;
  checkinHour: number;
  autoTravel: boolean;
  rewardCheckIntervalMinutes: number;
  travelLocationId: number;
  rewardNotifyOnClaim: boolean;
}
