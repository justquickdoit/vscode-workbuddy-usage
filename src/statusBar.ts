import * as vscode from 'vscode';
import { getSettings } from './config';
import { compact, creditCnySuffix, formatCredit, formatPercent } from './format';
import type { UsageService } from './usageService';
import type { RewardsService } from './rewardsService';
import type { UsageSnapshot, CreditSummary, RewardSnapshot } from './types';

const STATUS_CLICK_COMMAND = 'workbuddyUsage.statusClicked';

/** 本地数据（模型名、套餐名）进入 Markdown 前转义，防止注入。 */
function mdEscape(text: string): string {
  return String(text ?? '').replace(/([\\`*_{}\[\]()#+\-.!|~])/g, '\\$1');
}

function remainPercent(credit: CreditSummary | undefined): number {
  if (!credit || credit.total <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, (credit.remaining / credit.total) * 100));
}

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private cooldownUntil = 0;
  private ticker: NodeJS.Timeout | undefined;

  constructor(private readonly service: UsageService, private readonly rewards?: RewardsService) {
    this.item = vscode.window.createStatusBarItem('workbuddyUsage.status', vscode.StatusBarAlignment.Right, 45);
    this.item.name = 'WorkBuddy Usage';
    this.item.command = STATUS_CLICK_COMMAND;

    this.disposables.push(
      vscode.commands.registerCommand(STATUS_CLICK_COMMAND, () => this.handleClick()),
      service.onDidUpdate((snapshot) => this.render(snapshot)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('workbuddyUsage')) {
          this.render(this.service.getSnapshot());
        }
      })
    );
    if (rewards) {
      this.disposables.push(rewards.onDidUpdate(() => this.render(this.service.getSnapshot())));
    }
  }

  /** 状态栏悬浮窗中的刷新入口：带冷却，防止连续点击。 */
  private async handleClick(): Promise<void> {
    const now = Date.now();
    if (now < this.cooldownUntil) {
      const left = Math.ceil((this.cooldownUntil - now) / 1000);
      void vscode.window.setStatusBarMessage(`WorkBuddy Usage：刷新冷却中，${left}s 后可再次点击`, 2000);
      return;
    }
    this.cooldownUntil = now + getSettings().refreshCooldownSeconds * 1000;
    this.startTicker();
    await vscode.commands.executeCommand('workbuddyUsage.refresh');
  }

  private startTicker(): void {
    if (this.ticker) {
      return;
    }
    // 只改状态栏文字里的倒计时数字，不重建 tooltip 对象。
    // 重建 MarkdownString 会让 VS Code 重新渲染整个悬浮窗，产生闪烁。
    this.ticker = setInterval(() => {
      const left = Math.max(0, Math.ceil((this.cooldownUntil - Date.now()) / 1000));
      if (left <= 0) {
        if (this.ticker) {
          clearInterval(this.ticker);
        }
        this.ticker = undefined;
        this.render(this.service.getSnapshot());
        return;
      }
      this.updateCountdownInText(left);
    }, 1000);
  }

  /** 仅替换状态栏文本中的倒计时片段，保持 tooltip 引用不变。 */
  private updateCountdownInText(left: number): void {
    const current = String(this.item.text ?? '');
    const next = `${current.replace(/\s*⟳\s*\d+s\s*$/, '')}  ⟳ ${left}s`;
    this.item.text = next;
  }

  render(snapshot: UsageSnapshot | undefined): void {
    const settings = getSettings();
    if (!settings.statusBarEnabled) {
      this.item.hide();
      return;
    }

    const cooldownLeft = Math.max(0, Math.ceil((this.cooldownUntil - Date.now()) / 1000));
    const credit = snapshot?.credits;
    const remainPct = remainPercent(credit);
    const usedPercent = credit?.percent ?? 0;
    const warn = Boolean(snapshot?.degraded) ||
      (settings.warnCreditsBelow > 0 && credit !== undefined && credit.remaining < settings.warnCreditsBelow) ||
      usedPercent >= settings.warnUsagePercent;

    if (!snapshot) {
      this.item.text = '$(sync) WB 加载中';
      this.item.tooltip = this.buildTooltip(undefined, 0, 0, cooldownLeft);
      this.item.color = undefined;
      this.item.backgroundColor = undefined;
      this.item.show();
      return;
    }

    // 今日消耗片段：积分（含人民币折算）+ Token（通用缩写），在状态栏常驻显示。
    const today = snapshot.today;
    const todayCny = creditCnySuffix(today.credit);
    const todayText = `今 ${formatCredit(today.credit)}${todayCny}·${compact(today.tokens)}tok`;

    switch (settings.statusBarFormat) {
      case 'credits':
        this.item.text = credit
          ? `$(credits) WB ${formatCredit(credit.remaining)}/${formatCredit(credit.total)} (剩余${formatPercent(remainPct)}) · ${todayText}`
          : `$(warning) WB 无余额数据 · ${todayText}`;
        break;
      case 'tokens':
        this.item.text = `$(symbol-numeric) WB ${compact(snapshot.totals.totalTokens)}tok · ${todayText}`;
        break;
      case 'percent':
        this.item.text = credit
          ? `$(graph) WB 剩余 ${formatPercent(remainPct)} · ${todayText}`
          : `$(warning) WB 无余额数据 · ${todayText}`;
        break;
      default:
        const creditText = credit
          ? `${formatCredit(credit.remaining)}/${formatCredit(credit.total)} (剩余${formatPercent(remainPct)})`
          : '余额 N/A';
        this.item.text = `$(pulse) WB ${creditText} · 今${formatCredit(today.credit)}${todayCny}/${compact(today.tokens)}tok`;
    }

    const hitRate = snapshot.totals.inputTokens > 0
      ? (snapshot.totals.cachedTokens / snapshot.totals.inputTokens) * 100
      : 0;
    this.item.tooltip = this.buildTooltip(snapshot, remainPct, hitRate, cooldownLeft);
    this.item.color = warn
      ? new vscode.ThemeColor('statusBarItem.warningForeground')
      : new vscode.ThemeColor('statusBarItem.foreground');
    this.item.backgroundColor = warn
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
    this.item.show();
  }

  /** 到期时间显示：YYYY-MM-DD + 相对天数，已过期则明确标出。 */
  private formatExpiry(ts: number): string {
    const diff = ts - Date.now();
    const date = new Date(ts);
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    if (diff <= 0) {
      return `${day} 已到期`;
    }
    const days = Math.ceil(diff / (24 * 60 * 60 * 1000));
    if (days <= 1) {
      const hours = Math.max(1, Math.ceil(diff / (60 * 60 * 1000)));
      return `${day}（${hours}小时后）`;
    }
    return `${day}（${days}天后）`;
  }

  /**
   * 悬浮窗积分进度条：按剩余比例生成平行四边形块条。
   * 旧的 █ + ░ 方案中，░（LIGHT SHADE）在 Consolas 等等宽字体下会渲染成密集横纹，视觉上是一团毛刺；
   * 改用 ▰(U+25B0) + ▱(U+25B1)，斜边块在等宽字体下连贯干净，且不受 emoji 阴影与宽度不齐的影响。
   */
  private buildCreditBar(remainPct: number): string {
    const segments = 10;
    const safe = Math.max(0, Math.min(100, Number.isFinite(remainPct) ? remainPct : 0));
    const filled = Math.round((safe / 100) * segments);
    return '▰'.repeat(filled) + '▱'.repeat(segments - filled);
  }

  private buildTooltip(
    snapshot: UsageSnapshot | undefined,
    remainPct: number,
    hitRate: number,
    cooldownLeft: number
  ): vscode.MarkdownString {
    const tooltip = new vscode.MarkdownString();
    tooltip.isTrusted = true;
    tooltip.supportThemeIcons = true;

    tooltip.appendMarkdown('### WorkBuddy 用量\n\n');
    tooltip.appendMarkdown('---\n\n');

    if (snapshot?.credits) {
      const credit = snapshot.credits;
      tooltip.appendMarkdown(`**积分余额**　${formatCredit(credit.remaining)} / ${formatCredit(credit.total)}\n\n`);
      tooltip.appendMarkdown(`**剩余可用**　**${formatPercent(remainPct)}**　${this.buildCreditBar(remainPct)}\n\n`);
      tooltip.appendMarkdown(`已用 ${formatCredit(credit.used)}（${formatPercent(credit.percent)}）\n\n`);

      if (credit.packages.length > 0) {
        tooltip.appendMarkdown('---\n\n**额度构成（到期 / 下次刷新）**\n\n');
        for (const p of credit.packages.slice(0, 6)) {
          const expiry = p.expireAt ? this.formatExpiry(p.expireAt) : '无到期时间';
          tooltip.appendMarkdown(`- ${mdEscape(p.name)}：${formatCredit(p.remaining)}/${p.total.toFixed(0)} · ${mdEscape(expiry)}\n\n`);
        }
      }
    } else if (snapshot) {
      tooltip.appendMarkdown('**积分余额**　未获取（检查凭据或切换到 local 模式）\n\n');
    }

    if (snapshot) {
      const today = snapshot.today;
      tooltip.appendMarkdown('---\n\n**今日消耗**（今日 ⊂ 下方统计周期）\n\n');
      tooltip.appendMarkdown(`积分 ${formatCredit(today.credit)}${creditCnySuffix(today.credit)} · Token ${compact(today.tokens)}（${today.calls} 次请求）\n\n`);

      tooltip.appendMarkdown('---\n\n');
      const t = snapshot.totals;
      tooltip.appendMarkdown(`**统计 Token**（近 ${getSettings().scanDays || '全部'} 天）　${compact(t.totalTokens)}\n\n`);
      tooltip.appendMarkdown(`输入 ${compact(t.inputTokens)} + 输出 ${compact(t.outputTokens)} = ${compact(t.inputTokens + t.outputTokens)} · 缓存命中 ${compact(t.cachedTokens)}（${formatPercent(hitRate)}）\n\n`);
      const updated = new Date(snapshot.generatedAt).toLocaleString();
      tooltip.appendMarkdown(`更新于 ${mdEscape(updated)}${snapshot.degraded ? ' · 部分数据源异常' : ''}\n\n`);
    }

    // 每日福利（签到 / 猫猫旅行）
    const reward = this.rewards?.getSnapshot();
    if (reward) {
      tooltip.appendMarkdown('---\n\n**每日福利**　[立即执行](command:workbuddyUsage.runRewardsNow)\n\n');
      const c = reward.checkin;
      const t = reward.travel;
      const checkinMark = c.lastAction === 'claimed' || c.lastAction === 'already' ? '$(check)' : '$(circle-outline)';
      tooltip.appendMarkdown(`${checkinMark} 签到：${mdEscape(c.message)}${c.lastCredit > 0 ? `（+${c.lastCredit}）` : ''}\n\n`);
      const travelMark = t.lastAction === 'claimed' ? '$(check)'
        : t.lastAction === 'traveling' ? '$(sync~spin)'
          : t.lastAction === 'error' ? '$(warning)' : '$(circle-outline)';
      tooltip.appendMarkdown(`${travelMark} 旅行：${mdEscape(t.message)}${t.lastClaimDate ? ` · 最近领取 ${mdEscape(t.lastClaimDate)}` : ''}\n\n`);
      const auto = reward.enabled && (reward.enabled.checkin || reward.enabled.travel);
      if (auto && reward.nextCheckAt > 0) {
        const leftMs = reward.nextCheckAt - Date.now();
        let checkText: string;
        if (reward.pausedUntilTomorrow) {
          const resume = new Date(reward.nextCheckAt);
          const midnight = new Date(resume.getFullYear(), resume.getMonth(), resume.getDate()).getTime();
          checkText = Date.now() >= midnight
            ? '新的一天，等待恢复检查'
            : `今日福利已完成，明日 ${resume.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 恢复`;
        } else if (leftMs <= 0) {
          checkText = '即将检查';
        } else {
          const mins = Math.max(1, Math.ceil(leftMs / 60000));
          const at = new Date(reward.nextCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          checkText = `${at} · 约 ${mins} 分钟后`;
        }
        tooltip.appendMarkdown(`$(clock) 下次自动检查：${mdEscape(checkText)}\n\n`);
      } else if (!auto) {
        tooltip.appendMarkdown('$(clock) 自动检查已暂停\n\n');
      }
    }

    tooltip.appendMarkdown('---\n\n');
    // 冷却期间显示静态文案（不带秒数），秒数只在状态栏文字里更新，避免 tooltip 被重建。
    const refreshAction = cooldownLeft > 0
      ? '刷新冷却中'
      : `[立即刷新](command:${STATUS_CLICK_COMMAND})`;
    tooltip.appendMarkdown(`[打开用量面板](command:workbuddyUsage.openDashboard)　|　${refreshAction}`);
    return tooltip;
  }

  dispose(): void {
    if (this.ticker) {
      clearInterval(this.ticker);
    }
    this.item.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
