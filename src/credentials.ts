import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Credentials, ExtensionSettings } from './types';
import type { SafeLogger } from './logger';

const KEY_ACCESS = 'workbuddyUsage.accessToken';
const KEY_REFRESH = 'workbuddyUsage.refreshToken';
const KEY_UID = 'workbuddyUsage.uid';

function isPlainToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8;
}

/** WorkBuddy 5.6.2+ 会把敏感字段包成加密信封；本插件不尝试解密，直接跳过。 */
function decryptableButEncrypted(value: unknown): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const v = (value as { v?: { $wbEncrypted?: number } }).v;
  return v?.$wbEncrypted === 1;
}

export class CredentialManager {
  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly logger: SafeLogger
  ) {}

  async store(uid: string, accessToken: string, refreshToken?: string): Promise<void> {
    this.logger.registerSecret(accessToken);
    this.logger.registerSecret(refreshToken);
    await this.secrets.store(KEY_UID, uid.trim());
    await this.secrets.store(KEY_ACCESS, accessToken.trim());
    if (refreshToken) {
      await this.secrets.store(KEY_REFRESH, refreshToken.trim());
    } else {
      await this.secrets.delete(KEY_REFRESH);
    }
  }

  async clear(): Promise<void> {
    await Promise.all([
      this.secrets.delete(KEY_ACCESS),
      this.secrets.delete(KEY_REFRESH),
      this.secrets.delete(KEY_UID)
    ]);
  }

  async updateAccessToken(accessToken: string): Promise<void> {
    this.logger.registerSecret(accessToken);
    await this.secrets.store(KEY_ACCESS, accessToken.trim());
  }

  async hasStoredCredentials(): Promise<boolean> {
    return Boolean(await this.secrets.get(KEY_ACCESS));
  }

  async get(settings: ExtensionSettings): Promise<Credentials | undefined> {
    if (settings.credentialSource === 'none') {
      return undefined;
    }
    if (settings.credentialSource === 'localSnapshot') {
      return this.fromLocalSnapshot(settings.authDir);
    }

    const accessToken = await this.secrets.get(KEY_ACCESS);
    const uid = await this.secrets.get(KEY_UID);
    const refreshToken = await this.secrets.get(KEY_REFRESH);
    if (!accessToken || !uid) {
      return undefined;
    }
    this.logger.registerSecret(accessToken);
    this.logger.registerSecret(refreshToken);
    return { uid, accessToken, refreshToken, source: 'vscode-secret-storage' };
  }

  /**
   * 只读扫描 WorkBuddy/CodeBuddy 登录快照，按 uid 取 mtime 最新的一份。
   * 不写回文件、不切换账号、不解密加密信封、不输出 token。
   */
  private async fromLocalSnapshot(authDir: string): Promise<Credentials | undefined> {
    let names: string[];
    try {
      names = (await fs.readdir(authDir)).filter((n) => n.endsWith('.info'));
    } catch {
      this.logger.warn(`登录快照目录不可读：${authDir}`);
      return undefined;
    }

    const best = new Map<string, { cred: Credentials; mtime: number }>();
    for (const name of names) {
      const full = path.join(authDir, name);
      try {
        const stat = await fs.stat(full);
        const rawText = (await fs.readFile(full, 'utf8')).replace(/^\uFEFF/, '');
        const raw = JSON.parse(rawText) as Record<string, any>;
        const account = raw.account ?? {};
        const auth = raw.auth ?? {};
        const uid = String(account.uid ?? raw.uid ?? raw.user_id ?? raw.userId ?? '');
        const accessToken = auth.accessToken ?? account.accessToken ?? raw.accessToken;
        const refreshToken = auth.refreshToken ?? account.refreshToken ?? raw.refreshToken;

        if (!uid || !isPlainToken(accessToken)) {
          if (decryptableButEncrypted(accessToken)) {
            this.logger.warn(`快照 ${name} 的 accessToken 已加密，本插件不会尝试解密。`);
          }
          continue;
        }

        const cred: Credentials = {
          uid,
          accessToken,
          refreshToken: isPlainToken(refreshToken) ? refreshToken : undefined,
          source: `local-snapshot:${name}`
        };
        this.logger.registerSecret(accessToken);
        this.logger.registerSecret(refreshToken);

        const prev = best.get(uid);
        if (!prev || stat.mtimeMs > prev.mtime) {
          best.set(uid, { cred, mtime: stat.mtimeMs });
        }
      } catch (err) {
        this.logger.warn(`跳过损坏的登录快照 ${name}：${err instanceof Error ? err.message : '未知错误'}`);
      }
    }

    const candidates = [...best.values()].sort((a, b) => b.mtime - a.mtime);
    return candidates[0]?.cred;
  }
}
