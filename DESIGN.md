# 技术设计说明

## 目标与非目标

**目标**：在 VS Code 内提供可信的 WorkBuddy 用量视图；Token 数据本地可信、积分数据来自官方接口；凭据不落盘到项目目录；上游格式变化时降级而非误报。提供每日签到与猫猫旅行的自动化领取（均为产品内日常福利，幂等、低打扰）。

**非目标**：不改写 WorkBuddy 本地数据、不切换账号、不批量刷分或作用于他人账号、不逆向加密字段、不给出“1 积分 ≈ N token”的伪精确换算。

> 说明：0.1.4 起新增「每日福利」自动化，属于对上述原「不自动签到」非目标的有意变更。所有写操作都通过官方接口、以服务端状态为准，仅作用于当前登录账号，重复触发不会重复领取。

## 数据契约

`UsageRecord`（本地）与 `BillingRow`（官方）通过 `requestId` 合并，`UsageSnapshot` 是 UI 唯一输入。关键字段见 `src/types.ts`。

```
UsageRecord { ts, requestId?, model?, inputTokens, outputTokens, cachedTokens, totalTokens, source }
// source: 'trace' | 'projects' | 'cli-projects' | 'vscode-log'
BillingRow  { requestId, credit, model, client, requestTime }
CreditSummary { remaining, total, used, percent, packages[], updatedAt }
UsageSnapshot { generatedAt, mode, credits?, totals, byDay[], byModel[], recent[], health[], degraded }
```

## 分层与依赖方向

```
extension.ts → statusBar.ts / usageView.ts
             → usageService.ts → localTraceProvider.ts
             → rewardsService.ts → apiProvider.ts → credentials.ts
```

依赖单向：`usageService` / `rewardsService` 只依赖 Provider 接口语义，不关心文件/HTTP 细节。`rewardsService` 复用 `apiProvider` 的鉴权请求（含 401/403 令牌刷新），自身只负责调度与幂等状态机。CodeBuddy CLI / Orca 会话已作为 `cli-projects` 数据源接入 `localTraceProvider`，与桌面端 trace/projects 共用解析与去重逻辑。

## 每日福利自动化（0.1.4+）

- **签到**：`checkin-activity-status` 查询当期活动与 `today_checked_in`；未签且过了 `checkinHour` 才调 `daily-checkin`。领取成功或服务端判定已签都写入 `lastDate`，天然幂等。活动 `end_time` 过后会提示换期，不写死活动名。
- **旅行**：三态状态机 `idle →（depart）→ traveling →（到账）arrived →（claim）→ idle`。`idle` 且未达每日上限且当天未派过才派发；`traveling` 跳过；`arrived` 领取奖励。首次派发前检测有无 active buddy，无则同意协议 + 领养。派遣时 `buddy_id` 取 `buddy/info` 的 `instance_id`。
- **幂等依据**：以服务端状态为准（签到 `today_checked_in`、旅行 `state`/`daily_limit_reached`），本地 `lastDate` / `lastDepartDate` 仅用于减少请求，即使缓存丢失也不会重复领取。
- **调度**：独立定时器，默认每 30 分钟巡检一次；失败按 `2^n` 退避（上限 2 小时）。签到在时间到达前不 aggressive 请求。开关、起始小时、间隔、目的地均可配置。
- **当日收工**：今日签到已完成、今日已派猫/达上限，且无在途或待领取旅行（且启用项无报错）时，暂停当日全部巡检，直接排程到次日 `max(9, checkinHour):00` 恢复，不再产生无效接口请求；次日到点自动重新开启检查。手动「立即签到 · 派猫猫」仍可在暂停期间执行。
- **隐私**：与用量模块共用同一凭据来源；token 只进请求头，不落盘、不进日志（沿用 `SafeLogger` 脱敏）。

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
| trace / CLI 目录变化 | `config.ts` 默认值或配置项 `traceDir` / `cliProjectsDir` |
| trace 字段改名 | `localTraceProvider.ts` 的 `findUsageCandidates` / `toRecord` |
| 官方接口字段改名 | 配置项 `apiRemainingPath` / `apiTotalPath` / `apiUsedPath`，无需改代码 |
| 接口域名或路径变化 | `apiProvider.ts` 顶部常量 `BASE` / `PATH_*` |
| 登录快照格式变化 | `credentials.ts` 的 `fromLocalSnapshot()` |
| 签到/旅行接口路径变化 | `apiProvider.ts` 顶部 `PATH_CHECKIN*` / `PATH_TRAVEL*` / `PATH_BUDDY*` 常量 |
| 签到/旅行返回字段改名 | `apiProvider.ts` 奖励方法里的 `deepFind` 键名数组 |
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
