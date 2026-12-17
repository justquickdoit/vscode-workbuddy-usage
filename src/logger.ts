import * as vscode from 'vscode';

/**
 * 输出通道logger。所有进入通道或诊断文本的内容都会经过脱敏：
 * 已注册的 secret 会被替换，常见 Bearer / token= 形态也会被替换。
 */
export class SafeLogger {
  private readonly channel: vscode.OutputChannel;
  private readonly secrets = new Set<string>();

  constructor(name: string) {
    this.channel = vscode.window.createOutputChannel(name);
  }

  registerSecret(value: string | undefined): void {
    if (value && value.length >= 6) {
      this.secrets.add(value);
    }
  }

  sanitize(text: string): string {
    let out = String(text ?? '');
    for (const secret of this.secrets) {
      out = out.split(secret).join('***');
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer ***');
    out = out.replace(/(accessToken|refreshToken|authorization|token)\s*[:=]\s*["']?[^"'\s,}]{8,}/gi, '$1=***');
    return out;
  }

  info(message: string): void {
    this.channel.appendLine(`[${new Date().toISOString()}] INFO  ${this.sanitize(message)}`);
  }

  warn(message: string): void {
    this.channel.appendLine(`[${new Date().toISOString()}] WARN  ${this.sanitize(message)}`);
  }

  error(message: string, err?: unknown): void {
    const detail = err instanceof Error ? err.message : err ? String(err) : '';
    this.channel.appendLine(`[${new Date().toISOString()}] ERROR ${this.sanitize([message, detail].filter(Boolean).join(' | '))}`);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
