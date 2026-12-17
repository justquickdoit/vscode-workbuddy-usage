# WorkBuddy Usage · VS Code 插件

在 VS Code 中展示 WorkBuddy 的**积分余额 / 额度构成 / 已消耗 Token / 请求级统计**。默认本地优先：Token 数据全部来自本机文件，不出网；只有在需要积分余额与官方账单时才访问官方接口，且凭据只存于 VS Code SecretStorage。

> 状态：可直接编译落地的完整工程（TypeScript + VS Code Extension API）。

---

## 1. GitHub 调研结论与可复用点

调研时间：2026-12-17。结论：**GitHub 上已有多款 WorkBuddy 积分/Token 看板，但未发现现成的 VS Code 插件形态实现**（最接近的 `wb-credits` 是 WorkBuddy Skill，非 VS Code 扩展）。因此本插件的实现策略是“复用数据层与指标口径，新建 VS Code 表现层”。

| 项目 | 形态 | 可复用部分 | 本插件的处理 |
| --- | --- | --- | --- |
| [CaoDonald/buddyToken](https://github.com/CaoDonald/buddyToken)（及 fork `akexin/buddyToken`） | Node 零依赖看板 | 官方接口路径与请求头；`requestId ↔ conversationRequestId` 回合级对齐；账单字段白名单（丢弃 `input` 正文）；本地 `auth/*.info` 账号发现；token 刷新去重 | 直接复用接口路径、字段白名单、刷新头 `X-Auth-Refresh-Source: plugin`；**不复用**账号切换与 token 备份功能 |
| [dellzou/workbuddy-usage-dashboard](https://github.com/dellzou/workbuddy-usage-dashboard) | Python + 单 exe 看板 | Adapter 层隔离上游格式；增量水位 + 幂等；字段漂移时“不入库 + 降级 + 保留旧值”；守恒校验 `total ≈ input + output`；SSE/轮询双通道；127.0.0.1 + Host 校验 | 复用 Adapter 思想与“漂移不写 0”的降级原则；插件侧改为 VS Code 事件推送，不启 HTTP 服务 |
| [cfrs2005/workbuddy-usage-stats](https://github.com/cfrs2005/workbuddy-usage-stats) | WorkBuddy Skill | `~/.workbuddy/traces` 新旧格式说明；`totalInputTokens / totalOutputTokens / totalCachedTokens` 口径；“token 量 / API 等价成本 / 积分”三种口径必须分开；倍率只信本机 `models[].credits`，官方未公开绝对基准 | 复用 token 口径与“不猜绝对积分”的约束；插件只展示官方余额与账单积分，不给出伪造的积分换算 |
| [j4rviscmd/vscode-zai-usage](https://github.com/j4rviscmd/vscode-zai-usage)、[takyoto/vscode-claude-usage-status](https://github.com/takyoto/vscode-claude-usage-status) | VS Code 插件 | 状态栏Item、SecretStorage 存 API Key、可配置刷新间隔、`displayMode`、内部 API 风险声明的写法 | 复用状态栏/SecretStorage/配置模式与“内部接口可能变更”的提示规范 |
| [Snow7-G/wb-credits](https://github.com/Snow7-G/wb-credits)、[clancy-feng/workbuddy-usage-status](https://github.com/clancy-feng/workbuddy-usage-status) | WorkBuddy Skill / 离线看板 | 按会话查看积分、缓存命中率、token 拆分的指标定义 | 复用指标定义，作为面板字段设计参考 |

官方文档只定义了积分的**计费规则**（模型 Token 定价 × 任务复杂度、按最先到期优先扣减、月度不结转），没有公开可查询的积分 API 或“1 积分 = N token”的固定换算。因此插件采用双数据源：官方接口给“余额事实”，本地 trace 给“token 事实”，二者不强行线性互换。

---

## 2. 整体结构

```
vscode-workbuddy-usage/
├── package.json               # 插件清单：命令、配置项、侧边栏视图
├── tsconfig.json
└── src/
    ├── extension.ts           # 激活入口，命令注册，错误通知
    ├── config.ts              # 配置读取与路径展开
    ├── types.ts               # 数据契约
    ├── logger.ts              # 输出通道 + secret 脱敏
    ├── credentials.ts         # SecretStorage / 本地登录快照（只读）
    ├── localTraceProvider.ts  # trace + projects jsonl 增量扫描、字段漂移降级
    ├── apiProvider.ts         # 官方余额/账单接口、token 刷新、错误分类
    ├── usageService.ts        # 聚合、缓存、刷新调度与指数退避
    ├── statusBar.ts           # 状态栏展示
    └── usageView.ts           # WebviewView 侧边栏面板（纯本地渲染，无 CDN）
```

数据流：

```
本地 ~/.workbuddy/traces/*.jsonl ─┐
本地 ~/.workbuddy/projects/**/*.jsonl ─┼─> LocalTraceProvider ─> UsageRecord[]
                                      │
官方 /billing/meter/* 接口 ────────────┴─> ApiProvider ─> CreditSummary + BillingRow[]
                                                        │
                                                  UsageService.aggregate()
                                                        │
                                     ┌──────────────────┼──────────────────┐
                                 StatusBar          WebviewView       globalState 缓存
```

---

## 3. 数据来源与配置方式

### 3.1 数据源

| 数据 | 来源 | 默认路径 / 接口 | 是否联网 |
| --- | --- | --- | --- |
| Token 用量、模型、请求数、缓存命中 | 本地 trace | `~/.workbuddy/traces/**/trace_*.json(.jsonl)` | 否 |
| 请求级 `conversationRequestId`、模型 | 本地会话 | `~/.workbuddy/projects/**/*.jsonl` | 否 |
| 积分余额与额度包 | 官方接口 | `POST https://www.workbuddy.cn/billing/meter/get-user-resource-summary` | 是（可选） |
| 套餐到期 / 下次刷新时间 | 官方接口 | `POST https://www.workbuddy.cn/v2/billing/meter/get-user-resource` | 是（可选） |
| 积分消耗明细 | 官方接口 | `POST https://www.workbuddy.cn/billing/meter/get-user-request-usage` | 是（可选） |
| 令牌刷新 | 官方接口 | `POST https://www.workbuddy.cn/v2/plugin/auth/token/refresh` | 是（可选） |
| 官方用量页 | 浏览器 | `https://www.codebuddy.cn/profile/usage` | 是（用户主动打开） |

统计口径：
- `totalTokens = inputTokens + outputTokens`；缓存命中 token 是输入的子集，**不与输入相加**。
- 缓存命中率 = `cachedTokens / inputTokens`。
- 积分余额以官方接口为准；账单积分按 `requestId` 与本地请求合并展示；插件**不推算绝对积分**。
- 日期按本机时区归日，可在 `scanDays` 中控制窗口。

### 3.2 凭据

三种模式（`workbuddyUsage.credentialSource`）：

1. `secret`（默认）：通过命令 **WorkBuddy Usage: 设置 API 凭据** 录入 uid / accessToken / refreshToken，写入 `context.secrets`（VS Code SecretStorage）。不写入 `settings.json`，不写入任何项目文件。
2. `localSnapshot`：只读扫描 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\*.info`，按 uid 取 mtime 最新的明文 token。不写回、不切换账号。WorkBuddy 5.6.2+ 的加密信封字段会被跳过，插件不尝试解密。
3. `none`：完全不访问凭据，仅使用本地数据源。

请求头复用了社区验证过的格式：`Authorization: Bearer <accessToken>`、`X-User-Id`、`X-Client-Platform: web`、`Origin/Referer` 指向 `www.workbuddy.cn`；刷新时附加 `X-Refresh-Token` 与 `X-Auth-Refresh-Source: plugin`。

### 3.3 主要配置项

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `workbuddyUsage.mode` | `hybrid` | `local` / `api` / `hybrid` |
| `workbuddyUsage.autoRefresh` | `true` | 自动刷新开关，手动刷新始终可用 |
| `workbuddyUsage.refreshIntervalSeconds` | `60` | 自动刷新间隔；连续失败按 2^n 退避，上限 30 分钟 |
| `workbuddyUsage.refreshCooldownSeconds` | `15` | 状态栏悬浮窗刷新按钮的点击冷却时间（5–120 秒） |
| `workbuddyUsage.pauseWhenWindowUnfocused` | `true` | 窗口未聚焦时跳过自动刷新 |
| `workbuddyUsage.credentialSource` | `secret` | 凭据来源 |
| `workbuddyUsage.homeDir` | 空 | WorkBuddy 数据根目录，留空为 `~/.workbuddy` |
| `workbuddyUsage.traceDir` / `projectsDir` / `authDir` | 空 | 分别覆盖默认子目录 |
| `workbuddyUsage.scanProjects` | `true` | 是否扫描会话 jsonl |
| `workbuddyUsage.scanDays` | `30` | 统计窗口天数，0 为全部 |
| `workbuddyUsage.statusBarFormat` | `creditsAndTokens` | `creditsAndTokens` / `credits` / `tokens` / `percent` |
| `workbuddyUsage.warnCreditsBelow` / `warnUsagePercent` | `200` / `80` | 警告阈值 |
| `workbuddyUsage.apiRemainingPath` / `apiTotalPath` / `apiUsedPath` | 空 | 官方接口字段改名时的点路径覆盖（如 `data.remainingCredits`） |
| `workbuddyUsage.requestTimeoutMs` | `10000` | 请求超时 |
| `workbuddyUsage.officialUsageUrl` | `https://www.codebuddy.cn/profile/usage` | 官方用量页 |

完整配置说明见 `package.json` 的 `contributes.configuration`。

---

## 4. 核心功能实现

- **今日统计**：`today` 维度按本机时区取当天日桶——积分来自官方账单当日求和，Token 来自本地 trace 当日记录。悬浮窗、侧边栏面板、状态栏文字均展示“今日消耗积分 / 今日使用 Token（K/M 缩写）/ 今日请求数”。“今日按模型”把当日账单积分与当日本地 Token 按模型名合并（`today.byModel`），面板以双进度条 + 数值表格展示。
- **套餐到期时间**：新增调用 `POST /v2/billing/meter/get-user-resource`，用 `PackageCode` / `PackageName` 把每条资源的 `CycleEndTime`（下次刷新）/ `ExpiredTime`（彻底到期）关联到额度分组；悬浮窗与面板显示“日期 + N 天后刷新”，该接口失败时降级为不显示到期时间，不影响其余数据。
- **本地扫描缓存**：按文件“大小 + mtime”缓存解析结果：文件未变时复用、变化时全量重解析。每次刷新都返回全量记录，避免“增量水位只返回新增行导致第二次刷新统计归零”的问题。重复请求按 `requestId` 去重。
- **字段漂移降级**：解析不出 usage 但发现 token/usage 字段时标记 `PARSE_DRIFT`，面板显示黄色告警并保留上次有效快照，不把用量误记为 0。
- **余额/账单**：余额接口返回 `data.TotalCredits`（剩余总额）与 `data.CreditGroups[]`（额度分组）；账单按 30 天窗口切分，`startTime`/`endTime` 必须是 `YYYY-MM-DD HH:mm:ss` 本地时间字符串（传毫秒时间戳会返回 HTTP 400），`pageSize=3000`，以 `requestTime` 按秒推进游标；仅提取 `requestId / credit / model / client / requestTime`，**丢弃 `input` 提问正文**。
- **刷新策略**：自动刷新 + 命令手动刷新 + 状态栏点击 + 面板按钮；配置变化 800ms 防抖后刷新；并发刷新合并为同一 Promise。状态栏悬浮窗的刷新按钮带 15 秒冷却（可配置），冷却中显示剩余秒数并拒绝触发；命令面板的刷新不受冷却限制，便于排查问题。
- **状态栏悬浮窗**：重新排版为“积分余额 → 剩余可用百分比 + 进度条 → 额度构成 → 今日消耗 → Token 统计 → 更新时间 → 操作链接”；状态栏文本同时显示“当前积分/总积分（剩余百分比）”。
- **防闪烁**：冷却倒计时只更新状态栏文字里的数字（`⟳ Ns`），不重建 tooltip 的 MarkdownString 对象；tooltip 在冷却期间显示静态“刷新冷却中”，避免悬浮窗每秒重绘闪烁。
- **侧边栏面板（重做）**：WebviewView 单页展示浮窗全部内容（积分余额/剩余进度条/今日消耗/额度构成与到期/统计 Token 明细/数据源状态），新增“今日各模型消耗”双进度条图表、近 14 天 Token 与积分趋势图、按模型账单与本地记录合并表格。面板刷新按钮同样带可配置冷却；提供复制诊断、清缓存重扫入口。视图注册提前并增加 `onView` 激活事件，避免“无数据提供程序”错误。
- **错误提示**：按 `AUTH_REQUIRED / AUTH_EXPIRED / RATE_LIMITED / API_ERROR / NETWORK_ERROR / PARSE_DRIFT / NO_DATA_SOURCE` 分类，通知中提供“设置凭据 / 查看输出 / 重试”操作，并说明本地数据是否仍可用。
- **隐私**：所有 OutputChannel 文本与剪贴板诊断经过 `SafeLogger.sanitize`：替换已注册 secret、`Bearer xxx`、`accessToken=...` 等形态；Webview 使用 nonce CSP，不加载外部脚本或 CDN。

---

## 5. 落地步骤

```bash
cd vscode-workbuddy-usage
npm install
npm run compile          # tsc 校验，当前工程已通过

# 方式 A：调试运行
# VS Code 打开本目录 → F5 → 资源管理器侧边栏底部查看 “WorkBuddy 用量概览”

# 方式 B：打 vsix 安装
npm run package
code --install-extension workbuddy-usage-0.1.0.vsix
```

首次使用建议：

1. 将 `workbuddyUsage.mode` 设为 `local`，确认能读到 trace（侧边栏显示 Token 卡片）。
2. 需要积分余额时，运行 **WorkBuddy Usage: 设置 API 凭据**，或把 `credentialSource` 改为 `localSnapshot`。
3. 若余额面板为空且输出面板提示“未识别到积分字段”，用官方用量页核对字段名后设置 `apiRemainingPath` / `apiTotalPath`。
4. 运行 **WorkBuddy Usage: 复制诊断信息（已脱敏）** 反馈问题。

### 命令清单

| 命令 | 作用 |
| --- | --- |
| `WorkBuddy Usage: 立即刷新` | 立即重新采集，忽略退避 |
| `WorkBuddy Usage: 打开用量面板` | 聚焦侧边栏 |
| `WorkBuddy Usage: 设置 API 凭据` | 通过输入框录入并存入 SecretStorage |
| `WorkBuddy Usage: 清除 API 凭据` | 删除 SecretStorage 中的凭据 |
| `WorkBuddy Usage: 清除本地缓存并全量重扫` | 清空快照与水位（不修改 WorkBuddy 文件） |
| `WorkBuddy Usage: 打开官方用量页` | 在浏览器打开官方页面 |
| `WorkBuddy Usage: 复制诊断信息（已脱敏）` | 复制健康状态与统计摘要 |

---

## 6. 已知限制

1. 官方 `/billing/meter/*` 接口并非公开文档接口，字段或域名可能变更。插件通过 `api*Path` 配置和降级提示降低影响，但不保证长期稳定。
2. WorkBuddy 5.6.2+ 的加密登录字段不会被解密；此时请使用 `secret` 模式手动录入凭据。
3. 本地 trace 的实时性取决于 WorkBuddy 何时把数据刷盘；面板刷新快不等于上游已写入。
4. 积分不能按天精确拆分：面板中的每日积分来自官方账单，若账单接口不可用则不展示，不做估算。
5. 暂未实现“按工作区过滤用量”；当前 `scanDays` 是全局窗口。可在 `LocalTraceProvider.toRecord()` 中按 `sessionId` 增加过滤。
6. 仅解析 token 计数，不读取思考文本；这与上游只回传 `reasoning_tokens` 一致。

---

## 7. License

MIT。
