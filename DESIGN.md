# 技术设计说明

## 目标与非目标

**目标**：在 VS Code 内提供可信的 WorkBuddy 用量视图；Token 数据本地可信、积分数据来自官方接口；凭据不落盘到项目目录；上游格式变化时降级而非误报。

**非目标**：不改写 WorkBuddy 数据、不切换账号、不自动签到、不逆向加密字段、不给出“1 积分 ≈ N token”的伪精确换算。

## 数据契约

`UsageRecord`（本地）与 `BillingRow`（官方）通过 `requestId` 合并，`UsageSnapshot` 是 UI 唯一输入。关键字段见 `src/types.ts`。

```
UsageRecord { ts, requestId?, model?, inputTokens, outputTokens, cachedTokens, totalTokens, source }
BillingRow  { requestId, credit, model, client, requestTime }
CreditSummary { remaining, total, used, percent, packages[], updatedAt }
UsageSnapshot { generatedAt, mode, credits?, totals, byDay[], byModel[], recent[], health[], degraded }
```

## 分层与依赖方向

```
extension.ts → statusBar.ts / usageView.ts
             → usageService.ts → localTraceProvider.ts
                               → apiProvider.ts → credentials.ts
```

依赖单向：`usageService` 只依赖 Provider 接口语义，不关心文件/HTTP 细节。新增数据源（例如 CodeBuddy CLI）时只需新增 Provider，不改 UI。

## 关键实现决策

| 决策 | 理由 | 代价 |
| --- | --- | --- |
| 本地数据为默认数据源 | 无网络、无凭据即可用；避免把会话正文发到任何服务 | 积分余额在 `local` 模式下不可见 |
| 凭据默认存 SecretStorage | 不进入 git、不进入 settings.json；VS Code 提供系统级加密存储 | 用户需手动录入一次 token |
| 增量字节水位 | 10 万级 jsonl 不必每次全量读；半行不误计 | 需处理文件截断与字段漂移 |
| 漂移时保留上次快照并标记 degraded | 把“读不到”与“用量为 0”区分开，避免误导 | 面板可能显示旧数据，需明确标注更新时间 |
| 账单只取白名单字段 | 提问正文属于敏感内容，不应进入缓存或诊断 | 无法展示账单的请求内容 |
| Webview 使用 nonce CSP + 无 CDN | 面板不加载外部资源，防止注入 | 图表需手写 SVG，样式需复用 VS Code 主题变量 |

## 上游变更适配点

| 变更 | 修改位置 |
| --- | --- |
| trace 目录变化 | `config.ts` 默认值或配置项 `traceDir` |
| trace 字段改名 | `localTraceProvider.ts` 的 `findUsageCandidates` / `toRecord` |
| 官方接口字段改名 | 配置项 `apiRemainingPath` / `apiTotalPath` / `apiUsedPath`，无需改代码 |
| 接口域名或路径变化 | `apiProvider.ts` 顶部常量 `BASE` / `PATH_*` |
| 登录快照格式变化 | `credentials.ts` 的 `fromLocalSnapshot()` |
| 新增展示指标 | `types.ts` 的 `UsageSnapshot` + `usageView.ts` 的 `render()` |

## 刷新与错误状态机

- 首次激活：读取 `globalState` 中上次快照并渲染；同时触发一次手动刷新。
- 成功：失败计数清零，按基础间隔调度。
- 失败：仅自动刷新累加失败次数，间隔 `base × 2^n`（上限 30 分钟）；手动刷新不累加。
- 窗口未聚焦：跳过本轮自动刷新并重新调度，不产生错误。
- 并发：进行中的刷新被复用，避免多命令触发重复扫描。

## 验证清单

1. `npm run compile` 无 TS 错误。
2. `local` 模式下面板出现 Token 卡片，状态栏显示 token 数。
3. 手动刷新两次，第二次“新增行数”为 0（水位生效）。
4. 清空 trace 目录后显示 `NO_DATA_SOURCE`，不清零上次快照。
5. `credentialSource=none` 时 API 健康项显示 `AUTH_REQUIRED`，本地数据仍可用。
6. 复制诊断信息中搜索不到 accessToken / refreshToken。
7. Webview 不发起任何外部网络请求（CSP `default-src 'none'`）。
