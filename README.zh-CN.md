<div align="center">

<img src="assets/banner.svg" alt="omp-smart-router：面向 omp 的难度、场景、额度与 KV 缓存感知自动路由器" width="880">

<br/>

[![License: MIT](https://img.shields.io/badge/license-MIT-2563eb.svg?style=flat-square)](LICENSE)
[![omp extension](https://img.shields.io/badge/omp-extension-7c3aed.svg?style=flat-square)](https://github.com/can1357/oh-my-pi)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-0f172a.svg?style=flat-square)](https://bun.sh)

[English](README.md) · **简体中文**

</div>

[omp](https://github.com/can1357/oh-my-pi) 的智能路由扩展，**为每条请求自动选择最合适的模型与思考强度（effort）**。专为同时订阅了多个 AI 套餐的开发者设计：简单问题不浪费顶级模型额度，复杂推理不落到弱模型上，长对话 KV 缓存不被轻易打断，已付费的额度也不在重置前白白浪费。

---

## 终端实录

<img src="assets/demo.gif" alt="OMP 终端实录：同一会话里，小问题走免费模型，多步修复走 DeepSeek V4.1 Flash，d4、d5 升到 Opus 5.5，换成新的小问题后降低思考档位" width="880">

## ✨ 核心特性

| | 特性 | 说明 |
| :---: | :--- | :--- |
| 🎯 | **难度优先** | 轻量判断模型为每条请求评定 `d1–d5`；候选模型必须先跨过智力门槛，再比较速度与成本 |
| 🧭 | **会话级场景** | 支持 7 类工作场景（`general`、`code`、`agentic`、`writing`、`research`、`science`、`math`），自动识别或 `/router scene` 固定，与选模解耦 |
| 📈 | **AA 多维榜单融合** | 结合 Artificial Analysis API 与公开榜单原始评测排名，按场景把各模型相对强项折算到有效智力分 |
| 📊 | **实时套餐额度调度** | 订阅渠道按 `quotaWeight × 5h/7d 压力` 计价，OpenCode Go 结合月度消耗与峰谷倍率；额度充裕时自动升档 |
| ♻️ | **KV 缓存与难任务保护** | 迟滞阈值防抖动；高难任务未完成时的短句补充自动保持原模型与思考档位，长会话优先保稳 |
| 🚀 | **中途动态升级** | 连续工具报错、简单任务超轮数或上下文陡增时自动升级一次，状态栏同步保留难度与场景信息 |
| 🛡️ | **故障切换与重放保护** | 自动跳过隔离模型与耗尽账号，为子任务附带跨渠道备选；自动裁剪/摘要超 150 KB 的 Antigravity ACP 重放 |
| 🌐 | **多机共享 AA 快照** | 仅在一台网关机运行 `aa-mirror.ts`，其余节点配 `aa.snapshotUrl` 即可共享每日快照，无需分发 API key |
| 🆓 | **免费 / 限免扫描** | 每 10 分钟扫描可用免费模型，`d1–d3` 优先路由至健康达标的免费模型；默认排除 `*-contributor` 训练模型 |

---

## 🗺️ 路由一览

### 难度分档

| | 难度 | 最低智力分 | 最低 effort | 典型选择\* |
| :---: | :--- | :---: | :---: | :--- |
| 🟢 | **d1** 琐碎任务 | `15` | `low` | 达标的免费模型（默认 `max` effort） |
| 🟢 | **d2** 常规任务 | `25` | `low` | 达标的免费模型（默认 `max` effort） |
| 🟡 | **d3** 多步协作 | `38` | `medium` | 优先达标免费模型，否则选达标付费模型 |
| 🟠 | **d4** 复杂权衡 | `50` | `high` | 顶级模型（如 Gemini Neon · `high`） |
| 🟣 | **d5** 原创推理 | `58` | `xhigh` | 最强顶级模型 |

<sub>\* 基于同时登录 Claude、ChatGPT/Codex、Google AI Pro 与 OpenCode Go 的典型结果。实际决策还综合场景加权、实时额度、延迟与上下文长度。</sub>

### 状态栏说明

```text
# 正常路由
router: d4 · auto/code/execution ↪ · keep-cache · anthropic/claude-opus-5-5:high (frontier)
        │    │    │    │         │   │             └─ 当前模型:思考强度 (档位)
        │    │    │    │         │   └─ 保持当前模型以保护缓存，不代表实际命中
        │    │    │    │         └─ 续接上一任务
        │    │    │    └─ 阶段 (analysis / design / execution / verification / wrapup)
        │    │    └─ 当前场景域
        │    └─ 场景模式 (auto/ 自动识别，manual/ 手动固定)
        └─ 当前难度 (d1–d5)

# 中途升级 / 故障恢复（完整保留难度与场景，不覆盖）
router: d4 · manual/writing/analysis ↪ · escalated (tool_errors) · anthropic/claude-opus-5-5:high (frontier)
router: d3 · auto/code/analysis · recovered · anthropic/claude-opus-5-5:medium (frontier)
```

---

## 🧭 会话场景与交互控制

场景选择与模型选择是**两个独立维度**，默认双自动：

| 用户操作 | 场景选择 | 模型路由 |
| :--- | :--- | :--- |
| 默认（无额外操作） | AI 自动识别（`auto/<场景>`） | 自动选择 |
| `/router scene writing` | 固定为 `manual/writing` | 仍自动选择（按 `writing` 权重打分） |
| `/router scene auto` | 恢复 AI 自动识别 | 自动选择（未关闭/未锁定时） |
| `/model` 手动切模型 | 保持当前场景 | 自动暂停本会话路由（`router: off · manual model`） |
| `/router on` | 保持当前场景 | 恢复自动路由 |
| `/router off` | — | 全局关闭路由 |

- **场景防抖**：自动切换场景需两次识别为同一个新的明确域，且中间没有识别为其他明确域，中途临时查代码或问细节不会打翻整个写作会话。“继续”、难任务中的短句补充、普通提问和不确定的判断既不计入，也不会打断计数。
- **高难任务稳定与短句保档**：高难或长上下文会话中，只要当前模型健康且达标就优先保持；难任务未结束时补发短句（如补充约束、纠偏）不会单独降档。纯题外问建议使用 omp 原生 `/btw`，不污染主对话历史。
- **按场景限定模型池**：通过 `sceneModels` 为特定场景限定候选模型（如把 `writing` 限定在偏好写作的模型中）。它仅约束路由器选模，并非访问控制；池为空时主会话提示并保留原模型，子任务阻止派发。

### 任务场景与 Artificial Analysis 评分维度

路由器以 OMP 综合智力分为基线，将模型在各维度上**相对自身综合分的偏差**折算进有效智力（默认 `capabilityBlend: 0.35`，总调整封顶 `±12`）。OMP 尚未评分的模型，取其 AA 综合分与旧版本基线中较高的一个。

| 场景 | 主要参考的 AA 维度与基准 |
| :--- | :--- |
| `general` | 综合智能指数（`general`） |
| `code` | Coding（`FrontierCode 2.0`、`TerminalBench 4.1`）、Agentic、Engineering |
| `agentic` | Agentic（`AutomationBench`、`AA Briefcase`、`TerminalBench 4.1`）、Strategy |
| `writing` | 写作代理组合（`legal`、`strategy`、`general`——AA 暂无独立论文写作榜） |
| `research` | Science、Engineering、Strategy、Economics |
| `science` | Science（`Terminal-Bench Science`、`CritPt v2 Hard`、`HLE Diamond`） |
| `math` | Science、Engineering、General |

> 免费 AA API 缺失的 `coding`、`agentic`、`science` 分项，按**精确模型版本 ID** 合并 [AA 公开榜单](https://artificialanalysis.ai/leaderboards/models) 原始评测排名合成相对分——它们是路由内部相对强弱，**不是 AA 官方指数**。手填 `capabilities` 优先于自动数据，分档 `intelligence` 覆盖优先于两者；全程不在本地跑模型评测。

---

## 🚀 快速开始

先安装 [OMP](https://github.com/can1357/oh-my-pi)，并登录至少一个模型渠道。已验证 **OMP 19.7.0**，未验证更早版本。

```bash
omp plugin marketplace add binkma-v/omp-smart-router
omp plugin install omp-smart-router@binkma-v
```

重启 `omp`，执行 `/router` 查看状态。默认所有可用渠道都能参与选模，包括按量付费 API。如果只想使用特定账号，请在发第一条请求前设置 `allowedProviders`。

<details>
<summary>其他安装与升级方式</summary>

```bash
# 作为普通扩展安装（每次启动自动加载，`omp update` 不会清除）
git clone https://github.com/binkma-v/omp-smart-router.git ~/.omp/agent/extensions/smart-router

# 仅本次会话试用
omp -e ./omp-smart-router/src/index.ts

# 升级市场插件
omp plugin marketplace update binkma-v && omp plugin upgrade omp-smart-router@binkma-v
```

</details>

---

## ⌨️ 命令

| 命令 | 作用 |
| :--- | :--- |
| `/router` | 查看当前状态、场景、免费模型、实时额度与上次决策 |
| `/router scene [auto\|<场景>]` | 查看或固定本会话场景（`general`、`code`、`agentic`、`writing`、`research`、`science`、`math`） |
| `/router models` | 列出候选模型的有效智力分、来源、tok/s、额度压力与上下文窗口 |
| `/router dryrun <请求>` | 预览分类、场景、目标模型与思考档位，不派发任务 |
| `/router aa` | 立即刷新 AA 数据（优先 `snapshotUrl`，否则 `apiKey`）并报告匹配覆盖率 |
| `/router quota` | 刷新 5h / 7d / 月度额度窗口 |
| `/router scan` | 刷新模型和额度；空闲且未锁定时，自动切离已不可用的当前模型 |
| `/router log [天数]` | 汇总近期路由决策、手动覆盖、升级与执行结果 |
| `/router pin` · `unpin` | 锁定或解锁本会话的当前模型 |
| `/router on` · `off` | 开启（同时恢复被手动切模暂停的会话）或全局关闭自动路由 |

---

## ⚙️ 配置

零配置可用。按需在 `~/.omp/agent/smart-router.json` 中只写要修改的字段。文件读不出来或不是 JSON 对象时，路由会暂停并提示，直到你改好；路由器不会覆盖它。

```json
{
  "allowedProviders": ["anthropic", "openai-codex", "antigravity-cli", "opencode-go", "meta"],
  "lowUsageHours": { "timeZone": "America/Los_Angeles", "startHour": 0, "endHour": 7, "weight": 0.2 },
  "aa": { "apiKey": "aa_..." },
  "sceneModels": {
    "writing": ["anthropic/claude-opus-5-5", "antigravity-cli/gemini-4-neon"]
  },
  "modelOverrides": {
    "meta/muse-ember-1.1": { "free": true, "freeWeight": 1.5 },
    "antigravity-cli/gemini-4-argon": { "disabled": true }
  }
}
```

<details>
<summary><b>全部配置项</b></summary>

| 选项 | 默认值 | 含义 |
| :--- | :--- | :--- |
| `enabled` | `true` | 全局开关 |
| `allowedProviders` | `[]`（所有可用渠道） | 非空时，只允许列表中的渠道参与选模 |
| `subscriptionProviders` | `anthropic`、`openai-codex`、`antigravity-cli`、`opencode-go` | 按套餐额度估算成本；如果某渠道用的是按量付费凭据，请将其从此列表移除 |
| `opencodeGoPlan` | `"go"` | OpenCode Go 套餐档位（`"go"`、`"go-plus"`、`"go-teams"`），用于月度消耗计算 |
| `classifierModels` | `[]`（自动） | 按顺序尝试可用评分模型，每次尝试单独计时；列表中没有可用模型时自动选一个。 |
| `allowTrainingModels` | `false` | 是否允许参与数据训练的 `*-contributor` 模型 |
| `cacheKeepContextTokens` | `16000` | 超过该上下文长度时，在合格候选中强化 `d1–d2` 缓存保护 |
| `switchHysteresis` | `0.14` | 从健康达标的当前模型切走所需的最小相对收益 |
| `freeModelEffort` | `"max"` | 免费推理模型的目标思考强度（自动裁剪到模型上限） |
| `lowUsageHours` | 不设 | 夜间低峰时段配置（`timeZone`、`startHour`、`endHour`、`weight`） |
| `antigravityUsageCommand` | 本机最新的 `~/.omp/antigravity-cli/bin/*/agy usage --json` | 读取 Antigravity 分组额度（Gemini 组与 Claude/GPT 组各自限额）的命令；Antigravity 登录在另一台机器时设为 `ssh` 命令，`[]` 表示关闭 |
| `midTaskEscalation` | 3 轮简单任务 · 2 次工具报错 · 增长 14k · 每条请求 1 次 | 中途升级触发阈值 |
| `antigravityReplay` | 开启 · 135 KB 上限 · 保留近 3 轮 | Antigravity ACP 150 KB 重放的裁剪与远期摘要配置 |
| `weights` | latency `1.0` · prefill `1.4` · output `0.9` · quota `0.75` | 综合成本项权重 |
| `maxTaskQuotaFraction` | `0.5` | 有可靠校准时，自动切换允许单个任务预计占用的 5 小时总额度比例上限；不是运行中强制停机的限额 |
| `quotaCalibrationUrl` | 本机 broker | 与本机共用订阅的可信镜像地址，如 `http://192.0.2.10:4001/smart-router-rates.json` |
| `aa` | `{ refreshIntervalMs: 86400000 }` | `apiKey`（或 `$AA_API_KEY`）、`snapshotUrl`（或 `$AA_SNAPSHOT_URL`，优先级更高）、`refreshIntervalMs` |
| `taskProfiles` | 内置 7 个场景 | 按场景部分覆盖各 AA 维度权重 |
| `capabilityBlend` | `0.35` | AA 相对偏差折算到 OMP 智力分的系数（总调整封顶 `±12`） |
| `sceneModels` | 不设 | 按场景指定 `provider/id` 精确候选白名单 |
| `decisionLog` | `true` | 是否写入本地决策日志 `smart-router-decisions.jsonl` |
| `modelOverrides` | `{}` | 按模型覆盖：`intelligence`、`capabilities`、`baseTps`、`quotaWeight`、`disabled`、`free`、`freeWeight` |

</details>

<details>
<summary><b>多机共享 AA 快照镜像（Tailscale / 内网）</b></summary>

多台机器使用 `omp` 时，只需在网关机保存一份 `aa.apiKey`，启动内置只读镜像服务即可共享每日快照（不重复消耗 AA 配额，工作节点无需存 key）：

```bash
# 在网关机启动（仅绑定 Tailscale / 内网 IP，不暴露公网）
# 把两处示例地址 192.0.2.10 替换为你的私网 IP。
BUN_BE_BUN=1 omp ~/.omp/agent/extensions/smart-router/src/aa-mirror.ts --bind=192.0.2.10:4001
```

提供接口：
- `GET /smart-router-aa.json` — 返回缓存的 `AaSnapshot` JSON（每 24h 自动刷新并与磁盘同步）
- `GET /health` — 返回 `{ ok, models, webMatches, fetchedAt }`

工作节点删去 `apiKey`，配置 `smart-router.json`（或环境变量 `AA_SNAPSHOT_URL`）：

```json
{
  "aa": {
    "snapshotUrl": "http://192.0.2.10:4001/smart-router-aa.json"
  }
}
```

</details>

---

## 🔍 工作原理

```mermaid
flowchart LR
  P[用户请求] --> J[轻量判断模型<br/>d1–d5 · 场景 · 阶段]
  J --> S[会话场景状态<br/>自动防抖 / 手动固定]
  S --> F[门槛过滤<br/>智力线 · 窗口 · 模型池 · 健康度]
  F --> C[综合打分<br/>AA 强项 · 延迟 · KV 缓存 · 额度]
  C --> R[模型 + Effort]
  R -.->|工具报错 / 超轮数 / 上下文暴涨| E[中途升级]
  E -.-> F
```

<details>
<summary><b>评级</b> — 判断模型与续接逻辑</summary>

- 判断模型仅接收有界请求摘录和最近四轮的结构化元数据，原始对话与工具输出保留在本地；单次超时 `4.5 s`。
- 自动从 OMP 智力分 ≥ `35` 的模型里按实测延迟加额度成本挑选判断模型；失败一次冷却 `10 分钟`，连续失败翻倍，最长 `6 小时`。
- 所有判断模型都不可用时，非简单确认一律按 `d3` 兜底，绝不往低猜。
- 「继续」「好的」沿用当前任务；降档需连续两次低难度常规轮次；高难任务未结束时的短句补充自动保持原模型与思考强度。

</details>

<details>
<summary><b>打分</b> — 能力、延迟、缓存与额度</summary>

- **每个 `(模型, effort)` 组合的预期成本**由四项构成：失败风险、延迟（权重从 `d1` 到 `d5` 由 `×1` 降至 `×0.15`）、切模重算 prefill（`×1` 降至 `×0.1`）以及输出与思考 token——确保长上下文不会阻碍难题升档。
- **计价方式**：订阅模型按标价估算相对消耗，不作为实际账单。默认按 10% 输入、5% 缓存写入（无单独写价时按输入价）、80% 缓存读取、5% 输出估算每百万 token 成本，再取 0.75 次幂。缺少标价时回退到模型档位；OpenCode Go 套餐和手动 `quotaWeight` 优先。按量渠道用标价，免费模型不计 token 成本。
- **任务预算**：`/router dryrun` 显示预计请求数、等价标价和有依据的额度占比。请求数按任务种类和难度从本机成功任务学习。切模时估算一次冷启动及后续多轮缓存读取、工具输入和输出。预计占剩余额度超过 10% 时加重惩罚，超过 25% 时优先选择能胜任且消耗更低的模型；预计耗尽余量或超过单任务上限时不自动切入。
- **实际消耗校准**：默认每小时从本机 broker 读取近 14 天的单账号、单模型记录。每个窗口至少需要 3 个一致样本；跨重置、封顶、混用等不可靠区间不用于校准。无可信数据时只用标价，不猜测剩余额度能支持多少请求。
- **多机共享**：在可信内网给 `aa-mirror.ts` 启动命令加 `--share-quota-rates`，同一订阅的客户端设置 `quotaCalibrationUrl`。此接口默认关闭；启用后无需认证即可读取模型名、校准系数、样本数和更新时间，不共享账号、机器、对话或用量明细。镜像不可达时最多沿用 24 小时内缓存的系数。
- **额度富余**：渠道压力低于 `0.9` 时，`d2–d4` 任务自动升一档。
- **Cursor**：Grok、Composer 和 Auto 算套餐额度；其他 Cursor 模型按标价计费（omp 没有标价时借用其他渠道的同名模型价格），只有免费和订阅模型都不达标时才使用。两个额度池分开计算。
- **子任务**：优先保留健康的已配置模型，`d1–d3` 的默认/`task` 子任务优先走低成本模型，并为 omp 原生重试附加跨渠道备选。

</details>

<details>
<summary><b>兜底</b> — 升级、额度、故障切换与重放裁剪</summary>

- **中途升级**（每条请求最多 1 次）：连续 2 轮工具报错、简单任务跑满 3 轮未结束、或上下文增长 `14k`（按 `d4` 重评）。
- **额度感知**：读取 omp `auth-gateway`（`/v1/usage`）或 `omp usage`；周度预测结合近 24 小时用量；5h 窗口 ≥ `96%` 或明确限流时优先保护。
- **故障切换**：模型不可用（403/404、不存在、数据政策拦截）隔离 `24 小时`，其他 HTTP 400 或提示词审核拒绝隔离 `10 分钟`，上下文超长不隔离；限流按提示重置时间隔离（缺省 `20 分钟`），账号/套餐级限额同步冷却整个 provider；不会自动重发失败请求。
- **Antigravity ACP 重放保护**：超 `150 KB` 上限时按阶段无损裁剪思考/工具输出、摘要远期历史并锁定前缀。

</details>

---

## 常见问题

**路由分类会把什么发给模型渠道？** 判断模型会收到有限长度的当前请求摘录和最近最多四轮的结构化元数据，不会收到原始聊天记录或工具输出。`/router dryrun` 也一样。主模型请求和可选的 Antigravity 重放处理是另外两条路径。

**会用到付费 API 吗？** 会。`subscriptionProviders` 只改变路由器的成本估算，不改变渠道的实际扣费规则。判断模型调用和主模型请求都可能按量计费。用 `allowedProviders` 限定路由器可以选择的渠道。

**状态栏的 `keep-cache` 代表按缓存价格扣费吗？** 不代表。它表示路由器保留了当前模型，避免不必要的切换；是否真的命中缓存以及如何扣费，由模型渠道决定。

## 🔒 本地数据

全部保存在 `~/.omp/agent/`，权限均为 `0600`：

| 文件 | 用途 |
| :--- | :--- |
| `smart-router.json` | 个人配置覆盖 |
| `smart-router-aa.json` | Artificial Analysis API 与公开榜单缓存快照 |
| `smart-router-telemetry.json` | 实时速度 EMA、TTFT、判断延迟、报错与隔离状态 |
| `smart-router-quota.json` | 5h/7d 额度缓存、网关模型列表与 OpenCode Go 额度表 |
| `smart-router-cooldowns/` | 从失败请求记录的 provider 级账号冷却 |
| `smart-router-decisions.jsonl` | 本地决策日志（仅截前 120 字；超 5 MB 自动轮换；设 `"decisionLog": false` 可关闭） |

---

## 🧪 开发

```bash
BUN_BE_BUN=1 omp test    # 使用 omp 内置 Bun 运行时
```

| 模块（`src/`） | 职责 |
| :--- | :--- |
| `index.ts` | omp 生命周期钩子、会话场景、状态栏与 `/router` 命令 |
| `classifier.ts` | 判断模型选择、难度/场景/阶段评级与短句保档 |
| `scorer.ts` | 门槛过滤、AA 场景加权、成本打分、迟滞保护与中途升级 |
| `catalog.ts` | 模型扫描、免费/限免识别与实时额度压力更新 |
| `aa.ts` · `aa-web.ts` | AA API 分页拉取、公开榜单排名合成与 `snapshotUrl` 导入 |
| `aa-mirror.ts` | 独立只读 HTTP 镜像服务，支持多机共享 AA 快照 |
| `quota.ts` · `allowance.ts` | 5h/7d 额度轮询、消耗预测与 OpenCode Go 月度/峰谷计价 |
| `antigravity-context.ts` | Antigravity ACP 150 KB 重放裁剪、远期摘要与前缀锁 |
| `decisions.ts` · `storage.ts` · `types.ts` | 决策日志、`0600` 原子持久化与共享类型定义 |

## License

MIT，见 [LICENSE](LICENSE)。
