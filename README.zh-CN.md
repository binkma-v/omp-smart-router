# omp-smart-router

[English](README.md) · 中文

一个面向 [omp (oh-my-pi)](https://github.com/can1357/oh-my-pi) 的**省钱、感知 KV Cache 成本与 5 小时/周额度的自动 `(模型, 思考深度)` 路由器**。

适合长期在单个命令行会话里做科研或开发的同学：在固定的订阅套餐下，把每一分钱和每一格配额榨干——简单问题自动分流到免费/高吞吐快模型，长上下文里优先保 KV Cache 避免反复重算 prefill，困难研究问题自动升档到旗舰推理模型，并根据**实时 5 小时和 7 天额度**动态调度。

---

## 省钱核心思路：四家订阅组合（The 4-Plan Stack）

与其按量付费烧高昂的 API 账单，或者把昂贵的旗舰周额度浪费在“查个 bash 命令”上，这套路由器的设计围绕**四家高性价比订阅套餐**在同一个 `omp` 命令行里协同工作：

| `omp` 中的 Provider | 对应订阅方案 | 实时额度可见性 | 在路由器中的定位 |
| :--- | :--- | :--- | :--- |
| **`anthropic`** | Claude Pro / Max（OAuth） | **可见（5h + 7d）** | 复杂推理、代码重构、深度 Debug 主力；周额度偏紧时自动保护。 |
| **`openai-codex`** | ChatGPT Plus / Pro（OAuth） | **可见（5h + 7d）** | 强力编程与数学推导主力；结合实时 5h/7d 进度与 Anthropic 自动负载均衡。 |
| **`antigravity-cli`** | **Google Gemini AI Pro（$8.99/月）** | Google 不开放额度接口（默认中性 `1.00x` + 限流自动退避） | 极高性价比档位，覆盖高速与旗舰 Gemini / Antigravity 模型。 |
| **`opencode-go`** | OpenCode Go + **限时免费 / 预览模型** | **可见（5h + 7d + 月度）** | 用 `$0` / 限时免费模型（如 `*-free`、`*-contributor`、新发布的免费预览模型）吃掉简单问答与分类器开销，并在周额度快重置前优先用完临期盈余。 |

> 不强制要求四家全买——路由器只会动态扫描你当前 `omp` 里实际登录/配置好的 provider，也可以在 `~/.omp/agent/smart-router.json` 里自由增删 `allowedProviders`。

---

## 核心设计

### 1. 二维 `(model, thinking_effort)` 联合决策
智力分读取 OMP 的 `model.int`，同一模型各推理档位共用该分数。推理档位独立控制思考预算。吞吐量以 `model.tps` 初始化，五次采样后使用实测 EMA。缺分时使用标为 `estimate` 的档次估值。手动配置的 `modelOverrides` 按档位优先覆盖，使用 OMP 分数尺度。`d1…d5` 的智力门槛分别为 15、25、38、50、58，先过门槛再比成本。免费模型只承担 `d1/d2`；`d3` 起只要有达标的付费模型，就不用免费模型。

1. **任务评估**。分类模型评估推理深度、创新性、约束复杂度、不确定性、机械执行占比和判断置信度。输入包含本轮片段和当前分支最近四轮的结构化信息，包括同一分类模型生成的目标摘要、助手回复类型和工具失败次数。历史原文与工具输出留在本地。恢复会话后，缺失的摘要通过本地规则估算。默认超时 4.5 秒，生成上限 768 个 token，包含供应商计入的内部推理。
   - **分类模型自动挑选**：`classifierModels` 为空（默认）时，从 OMP 智力分 ≥ 35 的模型里，按“预计等待 + 额度成本”排序。积累两次实测后，预计等待改用实测值。调用失败或超时的分类模型立即冷却 10 分钟，再失败则翻倍，最长 6 小时。配置了 `classifierModels` 时按其顺序优先。
   - 判断指令放在用户消息里，因为有的网关会替换或忽略自定义系统提示词。
   - 分类失败时不往低处猜：除“好”“继续”这类确认外，至少按 `d3` 处理。
   - OMP 在路由器换模型后会重跑 `before_agent_start`；同一条消息只分类一次。
2. **升降档**。付费推理模型在 `d3 / d4 / d5` 至少使用 `medium / high / xhigh`，受支持档位限制。“继续”直接继承当前任务。同一任务在机械执行、验证或收尾阶段连续两轮判定更简单才允许降一档。独立任务重新评估。验证失败、连续报错或简单任务超过 90 秒仍在调用工具时可以触发升档。
   - **难任务中的简单插问**：最近四轮内有 `d4+` 任务时，`d1/d2` 的请求保留当前模型和推理档位，不降级；之后说“继续”会回到那个难任务。这一轮里主模型发起的默认或 `task` 角色子代理改走便宜/免费模型；`smol`、`plan` 等已配置角色和显式指定模型的子代理不改。
   - **额度富余时更激进**：某服务商压力系数低于 0.9（到重置时用不完）时，它的模型按高一档难度选型和定档。
3. **预期成本**。除资源成本外，路由器还估算失败代价。成功率基于模型能力先验，暂未用实际任务结果校准。任务要求越高，失败的代价越大。资源成本包括
   - **跨模型冷切换重 Prefill 代价**（token 成本 + prefill 延迟）。权重随难度下降，`d1…d5` 分别乘 1、0.8、0.3、0.15、0.1：上下文长度不挡升级。长上下文留在原模型的额度优惠只给 `d1/d2`。
   - **可见输出 + 隐藏思考 token 开销**
   - **预期端到端耗时**（实测首字延迟和输出 `tok/s` 的 EMA）。耗时权重随难度下降，`d1…d5` 分别乘 1、0.8、0.5、0.25、0.15：难题宁可多等，也不要答错。
   - **配额稀缺度 × 实时 5h/7d 额度压力**

   `subscriptionProviders` 中的服务商按套餐额度计费，忽略 API 标价，token 开销按“配额权重 × 当前额度压力”计算。其他付费服务商仍按标价计费，免费模型不计 token 成本。

### 2. 切换模型时主动减少 Token 消耗（KV Cache 保护）
在长对话里贸然跨模型切换，会直接打废上一个 provider 的 prompt KV cache，导致整段历史上下文全部重新 prefill：
- `d1/d2` 独立任务在缓存阈值以下（默认 16k token）优先使用健康、达标的免费模型，默认开到它支持的最高档。在有分数的免费候选中，取距最高分两分以内的模型比较综合成本。长上下文会计入切换代价。
- **长上下文（`>= 16k` tokens）+ 简单题**：重 prefill 反而更费 token、更慢 → **留在当前模型（保住 KV cache，`re-prefill = 0`）**，仅把思考深度降为 `low`。
- **高难度科研/推导题（`d4~d5`）**：立刻升档到旗舰模型的 `high / xhigh`。
- **防抖滞后（Switch Hysteresis）**：当前模型健康且达标时，避免因微小分差来回横跳反复清空缓存。

### 3. 中途自动升档（Mid-Task Escalation）
路由器会在工具调用结束时检测以下信号，为下一轮重新选择模型和推理强度。
- **步数超预期**：简单任务（`d1/d2`）连续跑满 `3` 轮工具调用仍未结束；
- **连续工具报错**：任意非旗舰档连续出现 `2` 轮工具报错；
- **上下文骤增**。当前为 `d1–d3`、至少执行两轮工具且上下文增长达到 `14k` token 时，按 `d4` 重新选模。模型和推理档位都没变的重评不占用升档次数。

默认单次提问**最多升档 1 次**（`midTaskEscalation.maxEscalationsPerTask: 1`），防止反复抖动清空 KV Cache。

### 4. 动态扫描限时免费 / 新发布模型
各家经常会放出几周到几个月的限时免费/预览模型（例如 `*-free`、`*-contributor`、Meta 等新模型限时免费窗口）：
- 后台每 10 分钟（或手动 `/router scan`）自动扫描 `ctx.modelRegistry.getAvailable()`。
- 自动过滤 `embedding` 等非对话模型。
- 自动将 `$0` 或限时免费模型纳入零成本池；等免费窗口结束或下线后自动摘除、平滑回退。

### 5. 实时 5 小时 & 7 天额度感知（本机与远程机器通用）
配额快照在后台刷新。快照过期或跨过重置时间时，选模型和任务中途升档最多等待 1.2 秒，然后使用可用快照。

- **本机与远程机器都可用**：自动识别 `~/.omp/agent/models.yml`（同时兼容 YAML 和 JSON）中的 `omp` `auth-gateway`（`transport: pi-native`），直接请求 `GET /v1/usage`；无网关时自动回退到本地 `omp usage --json --no-extensions`。
- 各服务商的周、月额度分别按最近 24 小时内的用量变化预测重置前需求。历史不足时按窗口剩余时间估算，临期有余量时降低成本权重。
- 可选的 `lowUsageHours` 每天按指定时区生效。下例将午夜到早上 7 点的预计消耗设为白天的 20%。省略时全天等权。实际用量始终按服务商报告计算。
- 明确限流、额度耗尽或 5 小时用量达到 96% 时，仍会避开该服务商。
- **Google（`antigravity-cli`）**：虽然看不到额度（保持中性 `1.00x`），但一旦触发限流或连续报错，`turn_end` 钩子会自动施压降权 10 分钟。

---

## 安装方式

### 方式一：作为 OMP Plugin 安装（推荐，多机最省心）

```bash
omp plugin marketplace add binkma-v/omp-smart-router
omp plugin install omp-smart-router@binkma-v
```

后续更新：
```bash
omp plugin marketplace update binkma-v
omp plugin upgrade omp-smart-router@binkma-v
```

### 方式二：直接放进 `~/.omp/agent/extensions/`

```bash
git clone https://github.com/binkma-v/omp-smart-router.git ~/.omp/agent/extensions/smart-router
```

OMP 启动时会自动发现并常驻加载该目录，执行 `omp update` 升级 OMP 本体不会丢失扩展。

### 方式三：临时试用（不安装）

```bash
git clone https://github.com/binkma-v/omp-smart-router.git
omp -e ./omp-smart-router/src/index.ts
```

---

## 命令速查

在 `omp` 命令行内使用：

| 命令 | 说明 |
| :--- | :--- |
| `/router` 或 `/router status` | 查看开关状态、扫描到的免费模型、4 家实时 5h/7d 额度及上一轮路由决策 |
| `/router quota` | 强制刷新并查看 5h / 7d / 月度用量、重置倒计时和压力乘数 |
| `/router models` | 列出所有可用模型的 `INT` 和分数来源、实测 EMA `TPS`、配额权重和 `Q-PRES` |
| `/router dryrun <问题>` | 按当前上下文长度模拟路由决策（不实际发请求） |
| `/router log [天数]` | 汇总决策日志（默认 7 天）：难度分布、选中模型、切换次数、分类耗时、路由外的手动改动、中途升档和任务结束方式 |
| `/router scan` | 立刻重扫可用模型、限时免费模型与额度 |
| `/router pin` / `/router unpin` | 锁定/解锁当前会话的模型 |
| `/router on` / `/router off` | 全局开启/关闭自动路由 |

---

## 自定义配置

可选配置文件位于 `~/.omp/agent/smart-router.json`（执行 `/router on|off` 时会自动生成，也可手动创建微调权重或覆写某个模型的分数）：

```json
{
  "enabled": true,
  "lowUsageHours": { "timeZone": "America/Los_Angeles", "startHour": 0, "endHour": 7, "weight": 0.2 },
  "allowedProviders": ["anthropic", "openai-codex", "antigravity-cli", "opencode-go"],
  "subscriptionProviders": ["anthropic", "openai-codex", "antigravity-cli", "opencode-go"],
  "decisionLog": true,
  "cacheKeepContextTokens": 16000,
  "switchHysteresis": 0.14,
  "weights": {
    "latency": 1.0,
    "prefillToken": 1.4,
    "outputToken": 0.9,
    "quota": 1.1
  },
  "modelOverrides": {
    "antigravity-cli/gemini-4-neon": {
      "quotaWeight": 0.9
    }
  }
}
```

本地运行缓存文件（权限 `0600`）：
- `~/.omp/agent/smart-router-telemetry.json` — 在线实测 `tok/s` 与报错退避记录
- `~/.omp/agent/smart-router-quota.json` — 5h/7d 额度缓存快照
- `~/.omp/agent/smart-router-decisions.jsonl` — 决策日志：每次路由（含提示词前 120 字）、中途升档、故障切换、任务结束，以及模型或推理档位在路由器之外被改动的记录。超过 5 MB 时轮换为 `.1`。设 `"decisionLog": false` 可关闭。

---

## 代码结构与测试

```text
src/
├── index.ts       # OMP 生命周期钩子与 /router 命令
├── catalog.ts     # 动态模型扫描、限时免费识别与OMP 智力分与吞吐量
├── classifier.ts  # 0-token 启发式直通 + disableReasoning 极低开销分类器
├── decisions.ts   # 本地决策日志与 /router log 汇总
├── quota.ts       # auth-gateway /v1/usage 与 omp usage 抓取 + 5h/7d 节奏模型
├── scorer.ts      # 纯函数二维决策与 KV Cache 重 prefill 成本引擎
├── storage.ts     # 配置、遥测与配额快照的原子持久化
└── types.ts       # 公共类型与常量定义
tests/
├── scorer.test.ts     # 单元测试（动态扫描、计费方式、KV Cache 保护、难题升档、5h/7d 额度、网关解析）
├── classifier.test.ts # 任务继承与升降档
├── decisions.test.ts  # 决策日志读写与汇总
├── judges.test.ts     # 分类模型排序、冷却与实测
└── index.test.ts      # 在临时 HOME 中用模拟 OMP 跑完整钩子流程
```

运行测试（直接复用 OMP 内置的 Bun）：

```bash
BUN_BE_BUN=1 omp test
```

## License

MIT — 详见 [LICENSE](LICENSE)。
