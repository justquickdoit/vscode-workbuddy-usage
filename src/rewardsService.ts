import * as vscode from 'vscode';
import { getSettings } from './config';
import type { WorkbuddyApiProvider } from './apiProvider';
import type { SafeLogger } from './logger';
import type {
  CheckinState,
  ExtensionSettings,
  RewardSnapshot,
  TravelState
} from './types';

const SNAPSHOT_KEY = 'workbuddyUsage.rewardSnapshot.v1';

function dateKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function emptyCheckin(): CheckinState {
  return {
    lastDate: '',
    streakDays: 0,
    lastCredit: 0,
    active: true,
    lastAction: 'skipped',
    message: '尚未执行',
    updatedAt: 0
  };
}

function emptyTravel(): TravelState {
  return {
    state: 'unknown',
    lastDepartDate: '',
    lastClaimDate: '',
    dailyLimitReached: false,
    lastCredit: 0,
    lastAction: 'skipped',
    message: '尚未执行',
    updatedAt: 0
  };
}

/**
 * 每日签到与猫猫旅行的后台调度器。
 *
 * 设计要点：
 * - 幂等优先：所有写操作以服务端状态为准，本地日期仅用于减少重复请求；重复触发不会重复领取。
 * - 状态机驱动旅行：arrived → 领取；idle 且未达上限 → 派遣；traveling → 跳过等待。
 * - 失败退避：连续失败时按 2^n 放慢巡检，上限 2 小时；成功即清零。
 * - 不因窗口失焦而暂停：这是后台收益任务，与「用量刷新」的失焦暂停策略不同。
 */
export class RewardsService implements vscode.Disposable {
  private snapshot: RewardSnapshot;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<RewardSnapshot> | undefined;
  private failures = 0;
  private readonly emitter = new vscode.EventEmitter<RewardSnapshot>();

  readonly onDidUpdate = this.emitter.event;

  constructor(
    private readonly api: WorkbuddyApiProvider,
    private readonly state: vscode.Memento,
    private readonly logger: SafeLogger
  ) {
    this.snapshot = this.state.get<RewardSnapshot>(SNAPSHOT_KEY) ?? {
      generatedAt: 0,
      enabled: { checkin: true, travel: true },
      nextCheckAt: 0,
      checkin: emptyCheckin(),
      travel: emptyTravel()
    };
    // 兼容旧快照缺少 nextCheckAt 字段。
    if (!this.snapshot.nextCheckAt) {
      this.snapshot.nextCheckAt = 0;
    }
  }

  start(): void {
    this.emitter.fire(this.snapshot);
    // 首次延迟执行，避免与用量刷新同时打接口。
    this.schedule(3000);
  }

  getSnapshot(): RewardSnapshot {
    return this.snapshot;
  }

  /** 手动立即执行一轮；force=true 时即使自动开关关闭也会执行。 */
  runNow(force = false): Promise<RewardSnapshot> {
    if (this.running) {
      return this.running;
    }
    this.running = this.doRun(force).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private intervalMs(): number {
    const settings = getSettings();
    const base = settings.rewardCheckIntervalMinutes * 60 * 1000;
    const backoff = this.failures > 0 ? Math.min(4, 2 ** Math.min(this.failures, 2)) : 1;
    return Math.min(2 * 60 * 60 * 1000, base * backoff);
  }

  private schedule(delayMs?: number): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const settings = getSettings();
    if (!settings.autoCheckin && !settings.autoTravel) {
      // 自动化关闭时不安排下一次巡检，倒计时显示为 0。
      this.setNextCheck(0);
      return;
    }
    const delay = delayMs ?? this.intervalMs();
    this.setNextCheck(Date.now() + delay);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runNow(false).then(() => this.schedule());
    }, delay);
  }

  /** 写入下次检查时间，持久化并通知面板刷新倒计时。 */
  private setNextCheck(at: number): void {
    this.snapshot = { ...this.snapshot, nextCheckAt: at };
    void this.state.update(SNAPSHOT_KEY, this.snapshot);
    this.emitter.fire(this.snapshot);
  }

  private async doRun(force: boolean): Promise<RewardSnapshot> {
    const settings = getSettings();
    const doCheckin = force || settings.autoCheckin;
    const doTravel = force || settings.autoTravel;

    if (!doCheckin && !doTravel) {
      this.snapshot = {
        ...this.snapshot,
        generatedAt: Date.now(),
        enabled: { checkin: false, travel: false },
        nextCheckAt: 0
      };
      this.emitter.fire(this.snapshot);
      return this.snapshot;
    }

    const now = Date.now();
    const today = dateKey(now);
    const checkin = { ...this.snapshot.checkin };
    const travel = { ...this.snapshot.travel };
    const gainedMessages: string[] = [];
    let anyError = false;

    // ---- 每日签到 ----
    if (doCheckin) {
      const dueByTime = new Date(now).getHours() >= settings.checkinHour;
      if (checkin.lastDate === today) {
        checkin.message = '今日已签到';
        checkin.updatedAt = now;
      } else if (!force && !dueByTime) {
        checkin.lastAction = 'skipped';
        checkin.message = `未到签到时间（${settings.checkinHour}:00 后）`;
        checkin.updatedAt = now;
      } else {
        try {
          // 先查服务端状态：已签则直接记录，避免多余写请求。
          const status = await this.api.checkinStatus(settings);
          checkin.active = status.active;
          checkin.season = status.season;
          checkin.endTime = status.endTime;
          if (!status.active) {
            checkin.lastAction = 'skipped';
            checkin.message = status.endTime
              ? `签到活动未开启或已结束（截止 ${status.endTime}）`
              : '签到活动未开启';
            checkin.updatedAt = now;
          } else if (status.todayCheckedIn) {
            checkin.lastAction = 'already';
            checkin.streakDays = status.streakDays;
            checkin.lastDate = today;
            checkin.message = `今日已签到（连签 ${status.streakDays} 天）`;
            checkin.updatedAt = now;
          } else {
            const result = await this.api.doCheckin(settings);
            checkin.lastAction = result.action;
            checkin.message = result.message;
            checkin.updatedAt = now;
            if (result.action === 'claimed' || result.action === 'already') {
              checkin.lastDate = today;
              checkin.streakDays = Math.max(checkin.streakDays, result.streakDays);
              if (result.credit > 0) {
                checkin.lastCredit = result.credit;
                gainedMessages.push(`签到 +${result.credit}`);
              }
            } else {
              anyError = true;
            }
          }
        } catch (err) {
          anyError = true;
          checkin.lastAction = 'error';
          checkin.message = err instanceof Error ? err.message : '签到状态查询失败';
          checkin.updatedAt = now;
        }
      }
    }

    // ---- 猫猫旅行状态机 ----
    if (doTravel) {
      try {
        const status = await this.api.travelStatus(settings);
        travel.state = status.state;
        travel.dailyLimitReached = status.dailyLimitReached;
        travel.updatedAt = now;

        if (status.state === 'arrived') {
          // 已到达：领取奖励（幂等）。
          const result = await this.api.claimTravel(settings);
          travel.lastAction = result.action;
          travel.message = result.message;
          travel.updatedAt = now;
          if (result.action === 'claimed') {
            travel.lastCredit = result.credit;
            travel.lastClaimDate = today;
            travel.state = 'idle';
            gainedMessages.push(`旅行 +${result.credit}`);
          } else if (result.action === 'error') {
            anyError = true;
          }
        } else if (status.state === 'idle') {
          if (status.dailyLimitReached || travel.lastDepartDate === today) {
            travel.lastAction = 'skipped';
            travel.message = status.dailyLimitReached ? '今日已达派发上限' : '今日已派发';
          } else {
            // 确保有猫猫：没有则同意协议并领养。
            let info = await this.api.buddyInfo(settings);
            let buddyId = info.instanceId;
            let adopted = false;
            if (!info.hasBuddy) {
              const agreed = await this.api.agreeBuddy(settings);
              if (agreed) {
                const adopt = await this.api.adoptBuddy(settings);
                if (adopt.ok) {
                  adopted = true;
                  buddyId = adopt.instanceId;
                  if (!buddyId) {
                    info = await this.api.buddyInfo(settings);
                    buddyId = info.instanceId;
                  }
                }
              }
            }
            if (buddyId && buddyId > 0) {
              const dep = await this.api.departTravel(settings, settings.travelLocationId, buddyId);
              if (dep.ok) {
                travel.lastAction = adopted ? 'adopted' : 'departed';
                travel.lastDepartDate = today;
                travel.state = 'traveling';
                travel.message = dep.message;
              } else {
                anyError = true;
                travel.lastAction = 'error';
                travel.message = dep.message;
              }
            } else {
              anyError = true;
              travel.lastAction = 'error';
              travel.message = '未找到可派遣的猫猫，可能需要先开通成长计划或手动领养';
            }
          }
        } else if (status.state === 'traveling') {
          travel.lastAction = 'traveling';
          travel.message = '猫猫旅行中，等待到达后领取';
        } else {
          travel.lastAction = 'skipped';
          travel.message = '旅行状态未知，暂不操作';
        }
      } catch (err) {
        anyError = true;
        travel.lastAction = 'error';
        travel.message = err instanceof Error ? err.message : '旅行状态查询失败';
        travel.updatedAt = now;
      }
    }

    this.snapshot = {
      generatedAt: now,
      enabled: { checkin: settings.autoCheckin, travel: settings.autoTravel },
      nextCheckAt: this.snapshot.nextCheckAt,
      checkin,
      travel
    };
    await this.state.update(SNAPSHOT_KEY, this.snapshot);
    this.emitter.fire(this.snapshot);

    // 退避与日志
    if (anyError) {
      this.failures++;
    } else {
      this.failures = 0;
    }
    this.logger.info(
      `每日福利巡检完成：签到=${checkin.lastAction}（${checkin.message}），旅行=${travel.lastAction}（${travel.message}）`
    );
    if (gainedMessages.length > 0) {
      const text = `WorkBuddy 每日福利：${gainedMessages.join('，')}`;
      this.logger.info(text);
      if (settings.rewardNotifyOnClaim) {
        void vscode.window.showInformationMessage(text);
      }
    }
    return this.snapshot;
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.emitter.dispose();
  }
}
