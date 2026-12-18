import * as vscode from 'vscode';
import { getSettings } from './config';
import { CredentialManager } from './credentials';
import { SafeLogger } from './logger';
import { LocalTraceProvider } from './localTraceProvider';
import { VscodeLogProvider } from './vscodeLogProvider';
import { WorkbuddyApiProvider } from './apiProvider';
import { UsageService } from './usageService';
import { RewardsService } from './rewardsService';
import { StatusBarController } from './statusBar';
import { UsageViewProvider } from './usageView';
import type { ErrorCode, UsageSnapshot } from './types';

let service: UsageService | undefined;
let rewards: RewardsService | undefined;
let logger: SafeLogger | undefined;
let lastHealthSignature = '';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  logger = new SafeLogger('WorkBuddy Usage');
  const credentials = new CredentialManager(context.secrets, logger);
  const local = new LocalTraceProvider(context.globalState, logger);
  const vscodeLogs = new VscodeLogProvider(logger);
  const api = new WorkbuddyApiProvider(credentials, logger);

  service = new UsageService(local, vscodeLogs, api, context.globalState, logger);
  rewards = new RewardsService(api, context.globalState, logger);
  const view = new UsageViewProvider(context.extensionUri, service, rewards, logger);

  // 在 activate 早期同步注册视图 provider，确保 VS Code 恢复布局时 provider 已就绪。
  // viewId 使用全新 id，避免与 state.vscdb 中残留的旧 pane（dashboard/panel）冲突。
  context.subscriptions.push(view);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(UsageViewProvider.viewId, view, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );
  logger.info(`视图 provider 已注册：${UsageViewProvider.viewId}`);

  const statusBar = new StatusBarController(service, rewards);
  context.subscriptions.push(service, rewards, statusBar, logger);

  context.subscriptions.push(
    service.onDidUpdate((snapshot) => {
      notifyHealth(snapshot);
    })
  );

  const register = (id: string, handler: () => Promise<void>): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, async () => {
      try {
        await handler();
      } catch (err) {
        logger?.error(`命令 ${id} 执行失败`, err);
        void vscode.window.showErrorMessage(`WorkBuddy Usage：操作失败，详情见输出面板。${err instanceof Error ? ` ${logger?.sanitize(err.message) ?? ''}` : ''}`);
      }
    }));
  };

  register('workbuddyUsage.refresh', async () => {
    await service?.refresh('manual');
    void vscode.window.setStatusBarMessage('WorkBuddy Usage：已刷新', 2000);
  });

  register('workbuddyUsage.openDashboard', async () => {
    await vscode.commands.executeCommand(`${UsageViewProvider.viewId}.focus`);
    view.focus();
  });

  register('workbuddyUsage.setCredentials', async () => {
    const uid = await vscode.window.showInputBox({
      title: 'WorkBuddy Usage · 设置凭据 (1/3)',
      prompt: '输入账号 uid（可在 WorkBuddy 个人中心或登录快照中查看，勿输入邮箱以外的敏感信息）',
      ignoreFocusOut: true
    });
    if (!uid) {
      return;
    }
    const accessToken = await vscode.window.showInputBox({
      title: 'WorkBuddy Usage · 设置凭据 (2/3)',
      prompt: '输入 accessToken，仅保存在 VS Code SecretStorage，不会写入 settings.json',
      password: true,
      ignoreFocusOut: true
    });
    if (!accessToken) {
      return;
    }
    const refreshToken = await vscode.window.showInputBox({
      title: 'WorkBuddy Usage · 设置凭据 (3/3)',
      prompt: '输入 refreshToken（可选，直接回车跳过）',
      password: true,
      ignoreFocusOut: true
    });
    await credentials.store(uid, accessToken, refreshToken);
    void vscode.window.showInformationMessage('WorkBuddy Usage：凭据已安全保存。');
    await service?.refresh('manual');
  });

  register('workbuddyUsage.clearCredentials', async () => {
    const answer = await vscode.window.showWarningMessage('确认清除已保存的 WorkBuddy API 凭据？', '清除', '取消');
    if (answer !== '清除') {
      return;
    }
    await credentials.clear();
    void vscode.window.showInformationMessage('WorkBuddy Usage：凭据已清除。');
    await service?.refresh('manual');
  });

  register('workbuddyUsage.clearCache', async () => {
    const answer = await vscode.window.showWarningMessage('清除缓存并全量重扫本地文件？不会修改 WorkBuddy 的任何文件。', '清除', '取消');
    if (answer !== '清除') {
      return;
    }
    await service?.clearCache();
    void vscode.window.showInformationMessage('WorkBuddy Usage：缓存已清除并重新采集。');
  });

  register('workbuddyUsage.openUsagePage', async () => {
    const url = getSettings().officialUsageUrl;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  });

  register('workbuddyUsage.copyDiagnostics', async () => {
    const settings = getSettings();
    const snapshot = service?.getSnapshot();
    const payload = {
      generatedAt: new Date().toISOString(),
      settings: {
        mode: settings.mode,
        credentialSource: settings.credentialSource,
        scanDays: settings.scanDays,
        traceDir: settings.traceDir,
        projectsDir: settings.projectsDir,
        scanVscodeLogs: settings.scanVscodeLogs,
        vscodeLogDir: settings.vscodeLogDir,
        refreshIntervalSeconds: settings.refreshIntervalSeconds
      },
      health: snapshot?.health,
      totals: snapshot?.totals,
      hasStoredCredentials: await credentials.hasStoredCredentials()
    };
    await vscode.env.clipboard.writeText(logger?.sanitize(JSON.stringify(payload, null, 2)) ?? '');
    void vscode.window.showInformationMessage('WorkBuddy Usage：诊断信息（已脱敏）已复制到剪贴板。');
  });

  register('workbuddyUsage.runRewardsNow', async () => {
    const snap = await rewards?.runNow(true);
    const msg = `WorkBuddy 每日福利已执行：签到=${snap?.checkin.lastAction ?? 'N/A'}，旅行=${snap?.travel.lastAction ?? 'N/A'}`;
    void vscode.window.setStatusBarMessage(msg, 4000);
  });

  register('workbuddyUsage.rewardsStatus', async () => {
    const snap = rewards?.getSnapshot();
    if (!snap) {
      void vscode.window.showInformationMessage('WorkBuddy Usage：奖励状态尚未初始化。');
      return;
    }
    const c = snap.checkin;
    const t = snap.travel;
    const lines = [
      `签到：${c.lastAction} · ${c.message}${c.lastDate ? ` · 最近签到 ${c.lastDate}` : ''}`,
      `旅行：${t.lastAction} · ${t.message}${t.state !== 'unknown' ? ` · 状态 ${t.state}` : ''}`
    ];
    void vscode.window.showInformationMessage(`WorkBuddy 每日福利状态\n${lines.join('\n')}`);
  });

  // 配置变化后做轻量防抖刷新，避免拖动设置时反复扫描。
  let debounce: NodeJS.Timeout | undefined;
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('workbuddyUsage')) {
        return;
      }
      if (debounce) {
        clearTimeout(debounce);
      }
      debounce = setTimeout(() => {
        void service?.refresh('manual');
      }, 800);
    })
  );

  service.start();
  void service.refresh('manual');
  rewards.start();
}

export function deactivate(): void {
  service = undefined;
  rewards = undefined;
  logger = undefined;
}

function notifyHealth(snapshot: UsageSnapshot): void {
  const failed = snapshot.health.filter((h) => !h.ok);
  const signature = failed.map((h) => `${h.key}:${h.code ?? ''}`).join('|');
  if (!signature || signature === lastHealthSignature) {
    if (!signature) {
      lastHealthSignature = '';
    }
    return;
  }
  lastHealthSignature = signature;
  const first = failed[0];
  const actions: string[] = [];
  const code: ErrorCode | undefined = first.code;
  if (code === 'AUTH_REQUIRED' || code === 'AUTH_EXPIRED') {
    actions.push('设置凭据');
  }
  if (code === 'PARSE_DRIFT' || code === 'API_ERROR' || code === 'NETWORK_ERROR' || code === 'RATE_LIMITED') {
    actions.push('查看输出');
  }
  actions.push('重试');

  void vscode.window.showWarningMessage(
    `WorkBuddy Usage：${first.message}（本地数据${snapshot.totals.totalTokens > 0 ? '仍可查看' : '暂不可用'}）`,
    ...actions
  ).then((picked) => {
    if (picked === '设置凭据') {
      void vscode.commands.executeCommand('workbuddyUsage.setCredentials');
    } else if (picked === '查看输出') {
      logger?.show();
    } else if (picked === '重试') {
      void service?.refresh('manual');
    }
  });
}
