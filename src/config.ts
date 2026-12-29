import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExtensionSettings } from './types';

/** 把用户填写的 ~ 展开为家目录；相对路径按工作区根目录解析。 */
export function resolveUserPath(input: string): string {
  const raw = (input || '').trim();
  if (!raw) {
    return '';
  }
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  if (path.isAbsolute(raw)) {
    return raw;
  }
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length > 0 ? path.join(folders[0].uri.fsPath, raw) : path.resolve(raw);
}

export function getSettings(): ExtensionSettings {
  const c = vscode.workspace.getConfiguration('workbuddyUsage');
  const home = resolveUserPath(c.get<string>('homeDir', '')) || path.join(os.homedir(), '.workbuddy');
  const defaultAuth = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : path.join(os.homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  const defaultVscodeLogs = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'CodeBuddyExtension', 'Logs', 'VSCode')
    : path.join(os.homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Logs', 'VSCode');

  return {
    mode: c.get('mode', 'hybrid'),
    autoRefresh: c.get<boolean>('autoRefresh', true),
    refreshIntervalSeconds: Math.max(10, c.get<number>('refreshIntervalSeconds', 120)),
    refreshCooldownSeconds: Math.max(5, c.get<number>('refreshCooldownSeconds', 60)),
    pauseWhenWindowUnfocused: c.get<boolean>('pauseWhenWindowUnfocused', true),
    credentialSource: c.get('credentialSource', 'localSnapshot'),
    homeDir: home,
    traceDir: resolveUserPath(c.get<string>('traceDir', '')) || path.join(home, 'traces'),
    projectsDir: resolveUserPath(c.get<string>('projectsDir', '')) || path.join(home, 'projects'),
    cliProjectsDir: resolveUserPath(c.get<string>('cliProjectsDir', '')) || path.join(os.homedir(), '.codebuddy', 'projects'),
    scanCliProjects: c.get<boolean>('scanCliProjects', true),
    vscodeLogDir: resolveUserPath(c.get<string>('vscodeLogDir', '')) || defaultVscodeLogs,
    scanVscodeLogs: c.get<boolean>('scanVscodeLogs', true),
    authDir: resolveUserPath(c.get<string>('authDir', '')) || defaultAuth,
    scanProjects: c.get<boolean>('scanProjects', true),
    scanDays: Math.max(0, c.get<number>('scanDays', 30)),
    statusBarEnabled: c.get<boolean>('statusBarEnabled', true),
    statusBarFormat: c.get('statusBarFormat', 'creditsAndTokens'),
    warnCreditsBelow: Math.max(0, c.get<number>('warnCreditsBelow', 200)),
    warnUsagePercent: c.get<number>('warnUsagePercent', 80),
    maxRecentRows: Math.max(1, c.get<number>('maxRecentRows', 30)),
    requestTimeoutMs: Math.max(1000, c.get<number>('requestTimeoutMs', 10000)),
    apiRemainingPath: c.get<string>('apiRemainingPath', '').trim(),
    apiTotalPath: c.get<string>('apiTotalPath', '').trim(),
    apiUsedPath: c.get<string>('apiUsedPath', '').trim(),
    officialUsageUrl: c.get<string>('officialUsageUrl', 'https://www.codebuddy.cn/profile/usage'),
    autoCheckin: c.get<boolean>('autoCheckin', true),
    checkinHour: Math.max(0, Math.min(23, c.get<number>('checkinHour', 9))),
    autoTravel: c.get<boolean>('autoTravel', true),
    rewardCheckIntervalMinutes: Math.max(5, c.get<number>('rewardCheckIntervalMinutes', 30)),
    travelLocationId: Math.max(1, c.get<number>('travelLocationId', 1)),
    rewardNotifyOnClaim: c.get<boolean>('rewardNotifyOnClaim', false)
  };
}
