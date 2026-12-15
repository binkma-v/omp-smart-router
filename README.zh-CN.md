<div align="center">

<img src="assets/banner.svg" alt="omp-smart-router：请求 → 难度 d1–d5 → 打分 → 模型 + 思考强度" width="880">

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![omp extension](https://img.shields.io/badge/omp-extension-6f42c1.svg)](https://github.com/can1357/oh-my-pi)

[English](README.md) · 中文

</div>

[omp](https://github.com/can1357/oh-my-pi) 的扩展，**为每条请求自动选择模型和思考强度（effort）**。它是为同时订了好几个 AI 套餐的人设计的：简单问题不浪费顶级模型的额度，难题不会落到能力不够的模型上，付了钱的额度也不会在重置前白白过期。

## ✨ 功能

| | |
| :--- | :--- |
| 🎯 **难度优先** | 判断模型给每条请求打 d1–d5，模型先要达到 OMP 智力分的门槛，才比较成本 |
| 📊 **按套餐计价** | 订阅的 token 成本 = 额度权重 × 实时 5h/7d 压力；额度有富余时，自动升一档 |
| ♻️ **保护 KV 缓存** | 在符合条件的候选模型之间考虑缓存收益；长上下文本身不排除免费模型 |
| 🧩 **插队的小问题不换模型** | 难任务中间插一个简单问题，保持当前模型；简单的 subagent 用便宜模型 |
| 🚀 **中途升级** | 工具反复报错、简单任务一直跑不完、上下文大幅增长时，重新评估一次 |
| 🛡️ **故障切换** | 跳过被隔离的模型和额度耗尽的账号；切换当前模型，但不重发失败请求 |
| 🆓 **免费和限免模型** | 每 10 分钟重新扫描，d1–d3 优先选健康、能力达标且装得下请求的免费模型；会拿数据训练的模型默认不用 |
| 📝 **决策日志** | 每次路由、手动改动和结果都记在本地，`/router log` 查看汇总 |

## 🗺️ 路由一览

| | 难度 | 最低智力分 | 最低 effort | 典型选择\* |
| :---: | :--- | :---: | :---: | :--- |
| 🟢 | **d1** 琐碎 | 15 | low | 免费模型 |
| 🟢 | **d2** 常规 | 25 | low | 免费模型 |
| 🟡 | **d3** 多个相互依赖的步骤 | 38 | medium | 优先达标的免费模型，否则选达标的付费模型 |
| 🟠 | **d4** 需要权衡取舍 | 50 | high | 顶级模型（如 Gemini Neon · high） |
| 🟣 | **d5** 原创性推理 | 58 | xhigh | 最强的顶级模型 |

<sub>\* 登录 Claude、ChatGPT/Codex、Google AI Pro、OpenCode Go 四个套餐后的模拟结果。实际选择还取决于额度、延迟和上下文长度。</sub>

## 🚀 快速开始

```bash
omp plugin marketplace add binkma-v/omp-smart-router
omp plugin install omp-smart-router@binkma-v
```

重启 omp，输入 `/router` 查看状态。路由器会自动使用你已登录的 provider。

<details>
<summary>其他安装方式</summary>

```bash
# 作为普通扩展（每次启动自动加载，omp update 不会删除）
git clone https://github.com/binkma-v/omp-smart-router.git ~/.omp/agent/extensions/smart-router

# 只在本次会话试用
omp -e ./omp-smart-router/src/index.ts

# 升级插件
omp plugin marketplace update binkma-v && omp plugin upgrade omp-smart-router@binkma-v
```

</details>

## ⌨️ 命令

| 命令 | |
| :--- | :--- |
| `/router` | 状态、免费模型、额度、上一次决策 |
| `/router models` | 候选模型的智力分、tok/s、额度压力 |
| `/router quota` | 刷新 5h / 7d / 月度用量 |
| `/router dryrun <请求>` | 只看这条请求会被派给谁，不真正发送 |
| `/router log [天数]` | 最近的决策汇总 |
| `/router scan` | 刷新模型和额度；空闲且未锁定时，切换已不可用的当前模型 |
| `/router pin` · `unpin` | 锁定或解锁本会话的模型 |
| `/router on` · `off` | 打开或关闭自动路由 |

## ⚙️ 配置

可选。在 `~/.omp/agent/smart-router.json` 里只写你要改的项：

```json
{
  "allowedProviders": ["anthropic", "openai-codex", "antigravity-cli", "opencode-go", "meta"],
  "lowUsageHours": { "timeZone": "America/Los_Angeles", "startHour": 0, "endHour": 7, "weight": 0.2 },
  "modelOverrides": {
    "meta/muse-ember-1.1": { "free": true, "freeWeight": 1.5 },
    "antigravity-cli/gemini-4-argon": { "disabled": true }
  }
}
```

<details>
<summary>全部选项</summary>

| 选项 | 默认值 | 含义 |
| :--- | :--- | :--- |
| `allowedProviders` | anthropic、openai-codex、antigravity-cli、opencode-go | 可选的 provider |
| `subscriptionProviders` | 同上 | 按套餐额度计价，不看标价 |
| `classifierModels` | `[]`，即自动 | 优先尝试的判断模型 |
| `allowTrainingModels` | `false` | 是否允许会拿请求训练的 `*-contributor` 模型 |
| `cacheKeepContextTokens` | `16000` | 超过这个长度，在合格候选中更倾向于保留 d1–d2 的缓存 |
| `switchHysteresis` | `0.14` | 切换模型所需的最小收益 |
| `freeModelEffort` | `"max"` | 免费模型使用的 effort |
| `lowUsageHours` | 不设 | 这些夜间时段按较低需求预测额度 |
| `midTaskEscalation` | 3 轮简单任务 · 2 次工具错误 · 增长 14k · 每条请求最多 1 次 | 中途升级的触发条件 |
| `weights` | latency 1.0 · prefill 1.4 · output 0.9 · quota 0.75 | 各项成本的权重 |
| `decisionLog` | `true` | 记录本地决策日志 |
| `modelOverrides` | `{}` | 按模型覆盖：`intelligence`、`baseTps`、`quotaWeight`、`disabled`、`free`、`freeWeight`（默认 1，越高越优先选达标的免费模型） |

</details>

## 🔍 工作原理

<details>
<summary><b>评级</b>：判断模型</summary>

- 判断模型看到的是请求摘录，加上最近四轮的结构化元数据。原始历史和工具输出都留在本地。超时 4.5 秒。
- 判断模型自动挑选：从 OMP 智力分 ≥ 35 的模型里，按实测延迟加额度成本排序。
  - 某个判断模型失败一次，就先冷却 10 分钟；每再失败一次冷却时间翻倍，最长 6 小时。
- 如果所有判断模型都失败，也不会往低处猜：只要不是简单的确认，一律按 d3 处理。
- “继续”“好的”这类回复沿用当前任务的评级。要降一档，需要连续两次评得更低。

</details>

<details>
<summary><b>打分</b>：能力、延迟、缓存、额度</summary>

- **每个“模型 × effort”组合的预期成本**由四项相加：
  - 失败的风险；
  - 延迟，权重从 d1 到 d5 由 ×1 降到 ×0.15；
  - 切换模型带来的重新 prefill，权重从 d1 到 d5 由 ×1 降到 ×0.1；
  - 输出和思考 token。

  延迟和 prefill 的权重随难度降低，所以难的任务不会因为上下文长而升不上去。
- **计费方式**：
  - 订阅 provider 按“额度权重 × 5h/7d 压力”计；
  - 其他 provider 按标价计；
  - 免费模型不计 token 成本。
- **额度有富余**：某个 provider 的额度压力低于 0.9 时，d2–d4 的任务升一档。
- **插队的小问题**：d4 以上的任务后，独立的 d1–d2 问答不换模型，也不覆盖待继续的任务；新的实现任务会覆盖。d1–d3 的 default/`task` 子任务未指定模型时优先走便宜的路由。子任务保留可用的已配置模型，并提供其他渠道给 OMP 原生重试切换。
- **迟滞阈值**：防止在几个分数接近的模型之间来回切换。

</details>

<details>
<summary><b>兜底</b>：升级、额度、故障切换</summary>

- **中途升级**（每条请求最多一次）：
  - 连续两轮工具报错；
  - 简单任务跑了 3 轮还没结束；
  - 上下文增长 14k，此时按 d4 重新评估。
- **额度**：
  - 从 omp auth-gateway 的 `/v1/usage` 或 `omp usage` 读取；
  - 周度预测参考最近 24 小时的用量；
  - 5 小时窗口用到 96% 以上，或者收到明确的限流，这两种情况优先于其他规则。
- **故障切换**：
  - 策略或隐私类错误：隔离对应模型 24 小时；
  - 限流：按提示的重置时间隔离，未提供时间则隔离 20 分钟；明确是账号或套餐限额时，同渠道的模型也暂停使用；
  - 重新扫描不会清除尚未到期的隔离，也不会重发失败请求。

</details>

## 🔒 本地数据

全部存放在 `~/.omp/agent/`，权限为 `0600`：

| 文件 | 内容 |
| :--- | :--- |
| `smart-router.json` | 配置 |
| `smart-router-telemetry.json` | 速度、错误、隔离记录 |
| `smart-router-quota.json` | 额度缓存 |
| `smart-router-cooldowns/` | 从失败请求得到的渠道账号冷却时间 |
| `smart-router-decisions.jsonl` | 决策日志 |

决策日志里每条请求只保留前 120 个字，超过 5 MB 会自动轮换；设 `"decisionLog": false` 可以关闭。

## 🧪 开发

```bash
BUN_BE_BUN=1 omp test    # 使用 omp 自带的 Bun
```

`src/` 目录：

| 文件 | 作用 |
| :--- | :--- |
| `index.ts` | 钩子和命令 |
| `catalog.ts` | 扫描模型 |
| `classifier.ts` | 判断模型 |
| `scorer.ts` | 决策打分 |
| `quota.ts` | 额度计算 |
| `decisions.ts` | 决策日志 |
| `storage.ts` | 文件读写 |

## License

MIT，见 [LICENSE](LICENSE)。
