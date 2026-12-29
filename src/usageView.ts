import * as path from 'path';
import * as vscode from 'vscode';
import { getSettings } from './config';
import type { UsageService } from './usageService';
import type { RewardsService } from './rewardsService';
import type { SafeLogger } from './logger';
import type { UsageSnapshot, RewardSnapshot } from './types';

export class UsageViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewId = 'workbuddyUsage.overviewV2';
  private view?: vscode.WebviewView;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly service: UsageService,
    private readonly rewards: RewardsService,
    private readonly logger: SafeLogger
  ) {
    this.disposables.push(
      service.onDidUpdate((snapshot) => this.update(snapshot)),
      rewards.onDidUpdate((snapshot) => this.updateRewards(snapshot))
    );
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.logger.info('面板视图正在 resolve，开始生成 HTML');
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(this.extensionUri.fsPath, 'resources'))]
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    this.logger.info('面板视图 HTML 已设置');

    this.disposables.push(
      webviewView.webview.onDidReceiveMessage(async (message: { type?: string }) => {
        switch (message?.type) {
          case 'refresh':
            await vscode.commands.executeCommand('workbuddyUsage.refresh');
            break;
          case 'openUsagePage':
            await vscode.commands.executeCommand('workbuddyUsage.openUsagePage');
            break;
          case 'settings':
            await vscode.commands.executeCommand('workbench.action.openSettings', 'workbuddyUsage');
            break;
          case 'diagnostics':
            await vscode.commands.executeCommand('workbuddyUsage.copyDiagnostics');
            break;
          case 'clearCache':
            await vscode.commands.executeCommand('workbuddyUsage.clearCache');
            break;
          case 'runRewards':
            await vscode.commands.executeCommand('workbuddyUsage.runRewardsNow');
            break;
          case 'ready': {
            const settings = getSettings();
            void webviewView.webview.postMessage({ type: 'config', cooldownMs: settings.refreshCooldownSeconds * 1000, scanDays: settings.scanDays });
            const snapshot = this.service.getSnapshot();
            if (snapshot) {
              await webviewView.webview.postMessage({ type: 'update', snapshot });
            }
            const rewardSnapshot = this.rewards.getSnapshot();
            if (rewardSnapshot) {
              await webviewView.webview.postMessage({ type: 'rewards', snapshot: rewardSnapshot });
            }
            break;
          }
          default:
            break;
        }
      })
    );

    const snapshot = this.service.getSnapshot();
    if (snapshot) {
      void webviewView.webview.postMessage({ type: 'update', snapshot });
    }
    const rewardSnapshot = this.rewards.getSnapshot();
    if (rewardSnapshot) {
      void webviewView.webview.postMessage({ type: 'rewards', snapshot: rewardSnapshot });
    }
  }

  update(snapshot: UsageSnapshot): void {
    if (this.view) {
      void this.view.webview.postMessage({ type: 'update', snapshot });
    }
  }

  updateRewards(snapshot: RewardSnapshot): void {
    if (this.view) {
      void this.view.webview.postMessage({ type: 'rewards', snapshot });
    }
  }

  focus(): void {
    this.view?.show(true);
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};`;
    const codiconUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'resources', 'codicons', 'codicon.css'));

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>WorkBuddy Usage</title>
<link href="${codiconUri}" rel="stylesheet" />
<style>
  :root { --gap: 8px; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); padding: 12px; margin: 0; line-height: 1.45; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
  .head-left { min-width: 0; }
  h1 { font-size: 14px; margin: 0; letter-spacing: .3px; font-weight: 600; }
  .head-sub { font-size: 10px; opacity: .55; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .icon-btn { width: 28px; height: 28px; line-height: 1; padding: 0; font-size: 15px; border-radius: 5px; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 5px 10px; cursor: pointer; border-radius: 3px; font-size: 11px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: .5; cursor: not-allowed; }
  button.sec { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .primary-btn { width: 100%; padding: 8px 10px; font-size: 12px; font-weight: 600; border-radius: 5px; }
  /* 每日福利卡片 */
  .rewards-card { border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; background: var(--vscode-editorWidget-background); }
  .rewards-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .rewards-title { font-size: 12px; font-weight: 650; }
  .rewards-auto { font-size: 9px; font-weight: 500; padding: 1px 6px; border-radius: 8px; margin-left: 5px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); vertical-align: 1px; }
  .rewards-countdown { font-size: 10px; opacity: .6; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .rewards-body { display: flex; flex-direction: column; }
  .reward-item { position: relative; padding: 5px 0; min-height: 32px; }
  .reward-name { font-size: 11px; font-weight: 600; }
  .reward-desc { font-size: 10px; opacity: .65; margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding-right: 48px; }
  .reward-credit { position: absolute; right: 0; top: 5px; font-size: 12px; font-weight: 650; color: var(--vscode-charts-green, #23d18b); font-variant-numeric: tabular-nums; }
  .reward-sep { height: 1px; background: var(--vscode-panel-border); opacity: .6; }
  .rewards-foot { margin-top: 8px; }
  .done { color: var(--vscode-charts-green, #23d18b); }
  .pending { color: var(--vscode-charts-yellow, #e5c07b); }
  .err { color: var(--vscode-charts-red, #f14c4c); }
  /* 旅行进行中的转圈图标（与浮窗一致，使用 VS Code Codicon sync~spin） */
  .travel-spin { display: none; font-size: 12px; margin-left: 6px; vertical-align: -2px; }
  .travel-spin.on { display: inline-block; }
  .kpis { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gap); margin-bottom: 4px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px; background: var(--vscode-editorWidget-background); }
  .label { font-size: 10px; opacity: .72; letter-spacing: .3px; }
  .value { font-size: 21px; font-weight: 650; margin-top: 3px; word-break: break-word; font-variant-numeric: tabular-nums; }
  .value.sm { font-size: 16px; }
  .sub { font-size: 10px; opacity: .68; margin-top: 3px; font-variant-numeric: tabular-nums; }
  .section { margin-top: 16px; }
  .section-title { font-size: 12px; font-weight: 650; margin: 0 0 7px; display: flex; align-items: center; gap: 6px; }
  .section-title::before { content: ''; width: 3px; height: 12px; background: var(--vscode-button-background); border-radius: 2px; }
  .alert { border-left: 3px solid var(--vscode-inputValidation-warningBorder); background: var(--vscode-inputValidation-warningBackground); padding: 7px 9px; margin-bottom: 6px; font-size: 11px; border-radius: 2px; }
  .bar { height: 7px; border-radius: 4px; background: var(--vscode-progressBar-background); overflow: hidden; margin-top: 5px; }
  .bar > span { display: block; height: 100%; background: var(--vscode-button-background); border-radius: 4px; }
  .bar.credit > span { background: var(--vscode-charts-blue, #3794ff); }
  .bar.token > span { background: var(--vscode-charts-green, #23d18b); }
  table { width: 100%; border-collapse: collapse; font-size: 11px; }
  th, td { text-align: left; padding: 5px 4px; border-bottom: 1px solid var(--vscode-panel-border); }
  th { opacity: .65; font-weight: 500; font-size: 10px; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .muted { opacity: .6; }
  .pill { display: inline-block; padding: 1px 6px; border: 1px solid var(--vscode-panel-border); border-radius: 9px; font-size: 10px; margin-right: 5px; }
  svg { width: 100%; display: block; }
  .chart-label { font-size: 8px; fill: var(--vscode-editor-foreground); opacity: .6; }
  .chart-bar-t { fill: var(--vscode-charts-green, #23d18b); }
  .chart-bar-c { fill: var(--vscode-charts-blue, #3794ff); }
  .model-row { display: grid; grid-template-columns: minmax(70px, 1fr) 1.4fr auto; gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px solid var(--vscode-panel-border); font-size: 11px; }
  .model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .model-stats { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; font-size: 10px; opacity: .85; }
  .legend { display: flex; gap: 12px; font-size: 10px; opacity: .75; margin-top: 4px; }
  .legend i { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
  .foot { margin-top: 16px; padding-top: 8px; border-top: 1px solid var(--vscode-panel-border); font-size: 10px; opacity: .6; }
  .dualgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
</style>
</head>
<body>
<div class="head">
  <div class="head-left">
    <h1>📊 WorkBuddy 用量概览</h1>
    <div class="head-sub" id="footer-head">—</div>
  </div>
  <button id="btn-refresh" class="icon-btn" title="刷新用量数据">⟳</button>
</div>

<div id="alerts"></div>

<!-- 每日福利：签到与猫猫旅行的集中操作区 -->
<div class="rewards-card" id="rewards-card">
  <div class="rewards-head">
    <div class="rewards-title">每日福利 <span class="rewards-auto" id="rewards-auto">自动</span></div>
    <div class="rewards-countdown" id="rewards-countdown">下次检查 —</div>
  </div>
  <div class="rewards-body">
    <div class="reward-item">
      <div class="reward-name">每日签到</div>
      <div class="reward-desc" id="reward-checkin-desc">读取中…</div>
      <div class="reward-credit" id="reward-checkin-credit"></div>
    </div>
    <div class="reward-sep"></div>
    <div class="reward-item">
      <div class="reward-name">猫猫旅行<span class="codicon codicon-sync codicon-modifier-spin travel-spin" id="travel-spin"></span></div>
      <div class="reward-desc" id="reward-travel-desc">读取中…</div>
      <div class="reward-credit" id="reward-travel-credit"></div>
    </div>
  </div>
  <div class="rewards-foot">
    <button id="btn-rewards" class="primary-btn">立即签到 · 派猫猫</button>
  </div>
</div>

<div class="kpis" id="kpis"></div>

<div class="section">
  <div class="section-title">积分余额</div>
  <div class="card" id="creditcard"></div>
</div>

<div class="section">
  <div class="section-title">今日各模型消耗</div>
  <div class="card">
    <div id="todaymodels"></div>
    <div class="legend"><span><i class="chart-bar-c"></i>积分</span><span><i class="chart-bar-t"></i>Token</span></div>
  </div>
</div>

<div class="section">
  <div class="section-title">近 14 天趋势</div>
  <div class="dualgrid">
    <div class="card"><div class="label">Token</div><svg id="chart-token" viewBox="0 0 150 90" preserveAspectRatio="none"></svg></div>
    <div class="card"><div class="label">积分</div><svg id="chart-credit" viewBox="0 0 150 90" preserveAspectRatio="none"></svg></div>
  </div>
</div>

<div class="section">
  <div class="section-title">额度构成（到期 / 下次刷新）</div>
  <div id="packages" class="card muted">暂无套餐明细</div>
</div>

<div class="section">
  <div class="section-title">统计 Token 明细</div>
  <div id="tokenstats" class="card muted">暂无数据</div>
</div>

<div class="section">
  <div class="section-title">最近请求</div>
  <div id="recent"></div>
</div>

<div class="section">
  <div class="section-title">数据源状态</div>
  <div id="health" class="card muted"></div>
</div>

<div class="section">
  <div class="section-title">更多操作</div>
  <div class="row">
    <button id="btn-official" class="sec">官方用量页</button>
    <button id="btn-settings" class="sec">设置</button>
    <button id="btn-diagnostics" class="sec">复制诊断</button>
    <button id="btn-clearcache" class="sec">清缓存重扫</button>
  </div>
</div>

<div class="foot" id="footer"></div>

<script nonce="${nonce}">
(function () {
  var vscodeApi = acquireVsCodeApi();
  var cooldownMs = 60000;
  var cooldownUntil = 0;
  var ticker = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function compact(n) {
    n = Number(n) || 0;
    if (n >= 1000000) { return (n / 1000000).toFixed(1) + 'M'; }
    if (n >= 1000) { return (n / 1000).toFixed(1) + 'K'; }
    return String(Math.round(n));
  }
  function cnySuffix(credit) {
    var n = Number(credit) || 0;
    if (n <= 0) { return ''; }
    return '(¥' + (n * 0.014).toFixed(5) + ')';
  }
  function time(ts) {
    if (!ts) { return '-'; }
    var d = new Date(ts);
    return isNaN(d.getTime()) ? '-' : d.toLocaleString();
  }
  function shortId(id) {
    if (!id) { return '-'; }
    var full = String(id);
    return '<span title="' + esc(full) + '">' + esc(full.slice(0, 12)) + '</span>';
  }
  function expiryText(ts) {
    if (!ts) { return '无到期时间'; }
    var diff = ts - Date.now();
    var d = new Date(ts);
    var day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    if (diff <= 0) { return day + ' 已到期'; }
    var days = Math.ceil(diff / 86400000);
    return days <= 1 ? day + '（' + Math.max(1, Math.ceil(diff / 3600000)) + '小时后）' : day + '（' + days + '天后）';
  }
  function modelShort(name) {
    name = String(name || 'unknown');
    return name.length > 26 ? name.slice(0, 24) + '…' : name;
  }

  function updateRefreshButton() {
    var btn = document.getElementById('btn-refresh');
    var left = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
    if (left > 0) {
      btn.disabled = true;
      btn.textContent = '⟳ ' + left + 's';
    } else {
      btn.disabled = false;
      btn.textContent = '⟳ 刷新';
      if (ticker) { clearInterval(ticker); ticker = null; }
    }
  }

  function renderKpis(s) {
    var c = s.credits;
    var today = s.today || { credit: 0, tokens: 0, input: 0, output: 0, calls: 0, byModel: [] };
    var hitRate = s.totals.inputTokens > 0 ? (s.totals.cachedTokens / s.totals.inputTokens * 100) : 0;
    var remainPct = c && c.total > 0 ? Math.max(0, Math.min(100, c.remaining / c.total * 100)) : 0;
    var kpis = [
      ['积分余额', c ? c.remaining.toFixed(2) : 'N/A', c ? c.remaining.toFixed(0) + ' / ' + c.total.toFixed(0) : '需 API 数据源'],
      ['剩余可用', c ? remainPct.toFixed(1) + '%' : 'N/A', c ? '已用 ' + c.used.toFixed(2) + ' 分' : '-'],
      ['今日积分', today.credit.toFixed(2) + cnySuffix(today.credit), '今日 ' + today.calls + ' 次请求'],
      ['今日 Token', compact(today.tokens), '输入 ' + compact(today.input || 0) + ' · 输出 ' + compact(today.output || 0)],
      ['统计 Token', compact(s.totals.totalTokens), '周期累计'],
      ['缓存命中', hitRate.toFixed(1) + '%', compact(s.totals.cachedTokens) + ' token']
    ];
    document.getElementById('kpis').innerHTML = kpis.map(function (k) {
      return '<div class="card"><div class="label">' + esc(k[0]) + '</div><div class="value sm">' + esc(k[1]) + '</div><div class="sub">' + esc(k[2]) + '</div></div>';
    }).join('');
  }

  function renderCredit(s) {
    var c = s.credits;
    var el = document.getElementById('creditcard');
    if (!c) { el.innerHTML = '<div class="muted">未获取到积分余额（检查凭据或数据源模式）</div>'; return; }
    var remainPct = c.total > 0 ? Math.max(0, Math.min(100, c.remaining / c.total * 100)) : 0;
    el.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:baseline">' +
        '<span class="value">' + c.remaining.toFixed(2) + '</span>' +
        '<span class="sub">共 ' + c.total.toFixed(2) + ' · 已用 ' + c.used.toFixed(2) + '（' + c.percent.toFixed(1) + '%）</span>' +
      '</div>' +
      '<div class="bar credit"><span style="width:' + remainPct.toFixed(1) + '%"></span></div>' +
      '<div class="sub">剩余可用 ' + remainPct.toFixed(1) + '%</div>';
  }

  function renderTodayModels(s) {
    var today = s.today || {};
    var list = today.byModel || [];
    var el = document.getElementById('todaymodels');
    if (!list.length) { el.innerHTML = '<div class="muted">今日暂无按模型的用量数据</div>'; return; }
    var maxCredit = Math.max.apply(null, list.map(function (m) { return m.credit || 0; }).concat([0.0001]));
    var maxToken = Math.max.apply(null, list.map(function (m) { return m.tokens || 0; }).concat([1]));
    var html = list.map(function (m) {
      var cp = (m.credit / maxCredit * 100).toFixed(1);
      var tp = (m.tokens / maxToken * 100).toFixed(1);
      return '<div style="padding:6px 0;border-bottom:1px solid var(--vscode-panel-border)">' +
        '<div style="display:flex;justify-content:space-between;gap:8px;font-size:11px">' +
          '<span class="model-name" title="' + esc(m.model) + '">' + esc(modelShort(m.model)) + '</span>' +
          '<span class="model-stats">' + (m.credit || 0).toFixed(2) + ' 分 · ' + compact(m.tokens) + ' tok · ' + (m.calls || 0) + ' 次</span>' +
        '</div>' +
        '<div class="bar credit" title="积分 ' + (m.credit || 0).toFixed(2) + '"><span style="width:' + cp + '%"></span></div>' +
        '<div class="bar token" title="Token ' + (m.tokens || 0).toLocaleString() + '"><span style="width:' + tp + '%"></span></div>' +
      '</div>';
    }).join('');
    el.innerHTML = html;
  }

  function renderTrend(s, elementId, field, barClass) {
    var days = (s.byDay || []).slice(-14);
    var el = document.getElementById(elementId);
    var values = days.map(function (d) { return d[field] || 0; });
    var max = Math.max.apply(null, values.concat([1]));
    var svg = '';
    if (!days.length) {
      svg = '<text x="75" y="48" text-anchor="middle" class="chart-label">暂无数据</text>';
    } else {
      var step = 150 / days.length;
      days.forEach(function (d, i) {
        var v = d[field] || 0;
        var h = Math.max(2, (v / max) * 72);
        var x = i * step + step * 0.15;
        var w = step * 0.7;
        var label = field === 'tokens' ? compact(v) + ' tok' : v.toFixed(2) + ' 分';
        svg += '<rect class="' + barClass + '" x="' + x.toFixed(1) + '" y="' + (80 - h).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="1.5"><title>' + esc(d.date) + ': ' + esc(label) + '</title></rect>';
        if (i % Math.ceil(days.length / 4) === 0) {
          svg += '<text class="chart-label" x="' + (x + w / 2).toFixed(1) + '" y="89" text-anchor="middle">' + esc(d.date.slice(5)) + '</text>';
        }
      });
    }
    el.innerHTML = svg;
  }

  function renderPackages(s) {
    var c = s.credits;
    var el = document.getElementById('packages');
    var list = c && c.packages ? c.packages : [];
    if (!list.length) { el.innerHTML = '暂无套餐明细（需 API 数据源）'; el.className = 'card muted'; return; }
    el.className = 'card';
    el.innerHTML = list.map(function (p) {
      var pct = p.total > 0 ? (p.remaining / p.total * 100) : 0;
      return '<div style="margin-bottom:8px">' +
        '<div class="sub" style="display:flex;justify-content:space-between;gap:6px"><span>' + esc(modelShort(p.name)) + '</span><span>' + esc(p.remaining.toFixed(2)) + ' / ' + esc(p.total.toFixed(0)) + '</span></div>' +
        '<div class="sub">到期 / 刷新：' + esc(expiryText(p.expireAt)) + '</div>' +
        '<div class="bar"><span style="width:' + Math.max(0, Math.min(100, pct)).toFixed(1) + '%"></span></div>' +
      '</div>';
    }).join('');
  }

  function renderTokenStats(s) {
    var t = s.totals;
    var el = document.getElementById('tokenstats');
    var hitRate = t.inputTokens > 0 ? (t.cachedTokens / t.inputTokens * 100) : 0;
    el.className = 'card';
    el.innerHTML =
      '<div class="value sm">' + compact(t.totalTokens) + '</div>' +
      '<div class="sub">输入 ' + compact(t.inputTokens) + ' + 输出 ' + compact(t.outputTokens) + ' = ' + compact(t.inputTokens + t.outputTokens) + '</div>' +
      '<div class="sub">缓存命中 ' + compact(t.cachedTokens) + '（' + hitRate.toFixed(1) + '%）· 共 ' + t.calls.toLocaleString() + ' 次请求</div>';
  }

  function renderRecent(s) {
    var rows = (s.recent || []).map(function (r) {
      return '<tr><td>' + esc(time(r.time)) + '</td><td>' + shortId(r.requestId) + '</td><td>' + esc(modelShort(r.model)) + '</td><td class="num">' + esc(compact(r.tokens)) + '</td><td class="num">' + (r.credit == null ? '-' : esc(r.credit.toFixed(2))) + '</td><td>' + esc(r.source) + '</td></tr>';
    }).join('');
    document.getElementById('recent').innerHTML = rows
      ? '<table><thead><tr><th>时间</th><th>请求</th><th>模型</th><th class="num">Token</th><th class="num">积分</th><th>来源</th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<div class="card muted">暂无请求记录</div>';
  }

  function renderHealth(s) {
    var el = document.getElementById('health');
    el.className = 'card';
    el.innerHTML = (s.health || []).map(function (h) {
      return '<div class="sub"><span class="pill">' + esc(h.key) + '</span>' + (h.ok ? '正常' : '异常') + ' · ' + esc(h.message) + '</div>';
    }).join('') || '<div class="muted">无状态信息</div>';
    var alerts = (s.health || []).filter(function (h) { return !h.ok; }).map(function (h) {
      return '<div class="alert">[' + esc(h.code || 'WARN') + '] ' + esc(h.message) + '</div>';
    }).join('');
    document.getElementById('alerts').innerHTML = alerts;
  }

  function rewardCreditText(value) {
    return value > 0 ? '+' + (Number.isInteger(value) ? value : value.toFixed(0)) : '';
  }

  var nextCheckAt = 0;
  var nextCheckPaused = false;
  var countdownTicker = null;

  function updateCountdown() {
    var el = document.getElementById('rewards-countdown');
    if (!nextCheckAt || !el) { if (el) { el.textContent = '已暂停'; } return; }
    if (nextCheckPaused) {
      var resume = new Date(nextCheckAt);
      var midnight = new Date(resume.getFullYear(), resume.getMonth(), resume.getDate()).getTime();
      if (Date.now() >= midnight) { el.textContent = '新的一天 · 等待检查'; return; }
      var hh = String(resume.getHours()).padStart(2, '0');
      var mm = String(resume.getMinutes()).padStart(2, '0');
      el.textContent = '今日已完成 · 明日 ' + hh + ':' + mm + ' 恢复';
      return;
    }
    var left = nextCheckAt - Date.now();
    if (left <= 0) { el.textContent = '检查中…'; return; }
    var mins = Math.floor(left / 60000);
    var secs = Math.floor((left % 60000) / 1000);
    el.textContent = '下次检查 ' + mins + ':' + String(secs).padStart(2, '0');
  }

  function renderRewards(r) {
    if (!r) { return; }
    var c = r.checkin || {};
    var t = r.travel || {};
    var checkinDone = c.lastAction === 'claimed' || c.lastAction === 'already';
    var travelDone = t.lastAction === 'claimed';
    var checkinErr = c.lastAction === 'error';
    var travelErr = t.lastAction === 'error';
    var traveling = t.state === 'traveling' || t.lastAction === 'traveling';

    document.getElementById('reward-checkin-desc').textContent = c.message || '—';
    document.getElementById('reward-travel-desc').textContent = t.message || '—';
    var cc = document.getElementById('reward-checkin-credit');
    var tc = document.getElementById('reward-travel-credit');
    cc.textContent = rewardCreditText(c.lastCredit || 0);
    tc.textContent = rewardCreditText(t.lastCredit || 0);
    cc.className = 'reward-credit' + (cc.textContent ? ' done' : '');
    tc.className = 'reward-credit' + (tc.textContent ? ' done' : '');
    document.getElementById('reward-checkin-desc').className = 'reward-desc' + (checkinErr ? ' err' : (checkinDone ? ' done' : ' pending'));
    document.getElementById('reward-travel-desc').className = 'reward-desc' + (travelErr ? ' err' : (travelDone ? ' done' : ' pending'));
    document.getElementById('travel-spin').className = 'travel-spin' + (traveling ? ' on' : '');

    var auto = r.enabled && (r.enabled.checkin || r.enabled.travel);
    document.getElementById('rewards-auto').textContent = auto ? '自动' : '手动';
    document.getElementById('rewards-auto').style.display = auto ? '' : 'none';
    nextCheckAt = Number(r.nextCheckAt) || 0;
    nextCheckPaused = Boolean(r.pausedUntilTomorrow);
    updateCountdown();
    if (!countdownTicker) {
      countdownTicker = setInterval(updateCountdown, 1000);
    }
  }

  function render(s) {
    if (!s) { return; }
    var fh = document.getElementById('footer-head');
    if (fh) { fh.textContent = '模式 ' + esc(s.mode) + ' · 更新于 ' + time(s.generatedAt); }
    renderKpis(s);
    renderCredit(s);
    renderTodayModels(s);
    renderTrend(s, 'chart-token', 'tokens', 'chart-bar-t');
    renderTrend(s, 'chart-credit', 'credit', 'chart-bar-c');
    renderPackages(s);
    renderTokenStats(s);
    renderRecent(s);
    renderHealth(s);
    document.getElementById('footer').textContent = '模式 ' + esc(s.mode) + ' · 今日 ⊂ 统计周期 · 更新于 ' + esc(time(s.generatedAt));
  }

  document.getElementById('btn-refresh').addEventListener('click', function () {
    var now = Date.now();
    if (now < cooldownUntil) { updateRefreshButton(); return; }
    cooldownUntil = now + cooldownMs;
    updateRefreshButton();
    if (ticker) { clearInterval(ticker); }
    ticker = setInterval(updateRefreshButton, 1000);
    vscodeApi.postMessage({ type: 'refresh' });
  });
  document.getElementById('btn-official').addEventListener('click', function () { vscodeApi.postMessage({ type: 'openUsagePage' }); });
  document.getElementById('btn-settings').addEventListener('click', function () { vscodeApi.postMessage({ type: 'settings' }); });
  document.getElementById('btn-diagnostics').addEventListener('click', function () { vscodeApi.postMessage({ type: 'diagnostics' }); });
  document.getElementById('btn-clearcache').addEventListener('click', function () { vscodeApi.postMessage({ type: 'clearCache' }); });
  document.getElementById('btn-rewards').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    var original = btn.textContent;
    btn.textContent = '⏳ 执行中…';
    vscodeApi.postMessage({ type: 'runRewards' });
    setTimeout(function () { btn.disabled = false; btn.textContent = original; }, 4000);
  });

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg) { return; }
    if (msg.type === 'config') {
      cooldownMs = Number(msg.cooldownMs) || 60000;
    } else if (msg.type === 'update') {
      render(msg.snapshot);
    } else if (msg.type === 'rewards') {
      renderRewards(msg.snapshot);
    }
  });
  vscodeApi.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
