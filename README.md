# omp-smart-router

English · [中文](README.zh-CN.md)

A **cost-saving, KV-cache-aware automatic `(model, thinking_effort)` router** for [omp (oh-my-pi)](https://github.com/can1357/oh-my-pi).

Built for researchers and engineers who live in one CLI session all day and want to **stretch fixed subscription plans as far as possible** — automatically sending easy prompts to fast/free models, preserving prompt KV cache on long conversations instead of wasting tokens on cold re-prefill, escalating hard research questions to frontier models, and dynamically balancing across **live 5-hour and 7-day quota windows**.

---

## Why This Saves Money: The 4-Plan Stack

Instead of paying unpredictable pay-as-you-go API bills (or burning your expensive weekly quota on `"what bash command checks disk usage?"`), `omp-smart-router` is designed around combining **four subscription plans** in one unified `omp` workflow:

| Provider in `omp` | Typical Plan | Live Quota Visibility | Role in the Router |
| :--- | :--- | :--- | :--- |
| **`anthropic`** | Claude Pro / Max (OAuth) | **5h + 7d** | Frontier reasoning, deep debugging, writing. Protected automatically when 7d quota gets tight. |
| **`openai-codex`** | ChatGPT Plus / Pro (OAuth) | **5h + 7d** | Strong daily coding & math/proof frontier workhorse. Load-balanced against Anthropic via live 5h/7d pacing. |
| **`antigravity-cli`** | **Google Gemini AI Pro ($8.99/mo)** | Not exposed by Google (`1.00x` neutral + rate-limit backoff) | Incredible value-for-money tier for fast & frontier Gemini / Antigravity models. |
| **`opencode-go`** | OpenCode Go + **promotional / free models** | **5h + 7d + monthly** | Absorbs trivial/easy turns & classifier calls using `$0` / time-limited free models (`*-free`, `*-contributor`, new preview models), and uses expiring weekly quota before reset. |

> You don't need all four — the router dynamically scans whatever providers are authenticated in your `omp` instance (`allowedProviders` is configurable in `~/.omp/agent/smart-router.json`).

---

## How It Works

### 1. 2D `(model, thinking_effort)` Optimization
Intelligence isn't a single scalar per model — `low`, `medium`, `high`, and `xhigh` thinking efforts behave like distinct models with very different accuracy, latency, and hidden reasoning token budgets.

On every turn (`before_agent_start`):
1. **Task assessment**. The judge estimates reasoning depth, novelty, interacting constraints, uncertainty, mechanical execution and confidence. It sees the current excerpt and up to four turns of structured metadata, including generated goals from the same judge, response type and tool failure counts. Raw history and tool results stay local. After restart, missing summaries are reconstructed using local rules. The default timeout is 4.5 seconds with a 768-token generation cap including provider reasoning.
2. **Effort and model changes**. The paid reasoning floor for `d3 / d4 / d5` is `medium / high / xhigh`, capped by support. A short “continue” inherits the active task without a judge call. A related task needs two consecutive easier assessments in routine execution, verification or wrapup before dropping one level. A new task starts fresh. Failed checks, repeated errors or easy tasks still calling tools after 90 seconds can trigger escalation.
3. **Expected cost**. The router estimates the loss from failure alongside resource costs. Success estimates use model capability priors, with higher penalties for demanding work. They are uncalibrated. Resource terms include
   - **Cold re-prefill penalty** (token cost + prefill latency when switching models)
   - **Generated output + hidden thinking tokens** (scaled by effort level)
   - **Expected latency** (using **online EMA measured `tok/s`** from your own network/gateway)
   - **Quota scarcity × live 5h/7d pressure**

### 2. Token-Saving KV-Cache Protection on Model Switches
Switching models mid-session invalidates the previous provider's prompt KV cache and forces a full re-prefill of the entire conversation history.
- **Short context + easy turn**: Re-prefill cost is negligible → routes directly to a **free model** at its **maximum supported effort (`max` where supported, automatically clamped to `xhigh` otherwise)** — free tokens shouldn't be artificially throttled to `low`!


- **Long context (`>= 16k` tokens) + easy turn**: Re-prefill cost outweighs output savings → **stays on the active model (keeping KV cache warm, 0 re-prefill)** and simply **downgrades thinking effort to `low`**.
- **Hard / research turn (`d4..d5`)**: Escalates immediately to a frontier model at `high` / `xhigh`.
- **Switch hysteresis**: Prevents flapping back and forth between similarly scored models.

### 3. Mid-Task Escalation (When a Task Turns Out Harder Mid-Flight)
If a task was initially classified as easy (`d1/d2`) and handed to a free/fast model, `omp-smart-router` monitors each tool-calling turn (`turn_end`) and automatically escalates to a stronger `(model, effort)` before the next turn when it detects:
- **Step overflow**: an easy task is still running tool calls after `3` turns;
- **Consecutive tool errors**: `2` consecutive tool-error turns on any non-frontier tier;
- **Context growth**: context balloons by `>= 14k` tokens mid-task (e.g., pulling in large source files or logs).

Capped at **1 escalation per prompt** by default (`midTaskEscalation.maxEscalationsPerTask: 1`) so it never thrashes KV cache.

### 4. Dynamic Free & Promotional Model Scanning
Model catalogs change constantly — providers frequently roll out time-limited free or contributor preview models (e.g., `*-free`, `*-contributor`, `$0` Meta/open previews).
- Re-scans `ctx.modelRegistry.getAvailable()` automatically (every 10 minutes or via `/router scan`).
- Filters out non-chat / embedding models automatically.
- Automatically tags `$0` / promotional models into the zero-cost pool and drops them cleanly once a promo ends.

### 5. Live 5-Hour & 7-Day Quota Pacing (Local + Remote Gateway)

Refreshes provider quota windows asynchronously in the background (0ms added to your turns):
- **Works on remote machines too**: Automatically detects an `omp` `auth-gateway` (`transport: pi-native`) from `~/.omp/agent/models.yml` (both YAML and JSON) and queries `GET /v1/usage`, falling back to local `omp usage --json --no-extensions`.
- **Exhaustion avoidance (`>= 96%`)**: Immediately routes traffic away from exhausted 5h/7d windows until reset.
- **5h spike protection & 7d burn-rate pacing**: Smoothly increases quota pressure when burning ahead of schedule or running below 35% remaining.
- **Expiring surplus discount**: If a provider still has plenty of unused 7d quota about to reset soon (use-it-or-lose-it), gives it a gentle discount (`0.62x..0.85x`).
- **Google (`antigravity-cli`)**: Stays neutral (`1.00x`) since no usage endpoint exists, while `turn_end` error tracking applies automatic 10-minute backoff on rate-limit errors.

---

## Installation

### Option 1: Install as an OMP Plugin (Recommended)

```bash
omp plugin marketplace add binkma-v/omp-smart-router
omp plugin install omp-smart-router@binkma-v
```

Upgrade later with:
```bash
omp plugin marketplace update binkma-v
omp plugin upgrade omp-smart-router@binkma-v
```

### Option 2: Drop into `~/.omp/agent/extensions/`

```bash
git clone https://github.com/binkma-v/omp-smart-router.git ~/.omp/agent/extensions/smart-router
```

OMP automatically discovers and loads extensions from `~/.omp/agent/extensions/` on every startup, and `omp update` preserves them.

### Option 3: Try Temporarily Without Installing

```bash
git clone https://github.com/binkma-v/omp-smart-router.git
omp -e ./omp-smart-router/src/index.ts
```

---

## Commands

Inside `omp`:

| Command | Description |
| :--- | :--- |
| `/router` or `/router status` | Show router state, discovered free models, live 5h/7d quotas, and last routing decision |
| `/router quota` | Force-refresh and display 5h / 7d / monthly usage and computed pressure multipliers |
| `/router models` | Table of all discovered models with `Q(L/M/H/XH)`, live EMA `TPS`, quota weight, and `Q-PRES` |
| `/router dryrun <prompt>` | Simulate routing for `<prompt>` at current context size without sending it |
| `/router scan` | Immediately rescan available & promotional free models + quotas |
| `/router pin` / `/router unpin` | Lock or unlock the model for the current session |
| `/router on` / `/router off` | Enable or disable automatic routing globally |

---

## Configuration

Optional config file at `~/.omp/agent/smart-router.json` (auto-created when toggling `/router on|off`, or create manually to tune weights and per-model overrides):

```json
{
  "enabled": true,
  "allowedProviders": ["anthropic", "openai-codex", "antigravity-cli", "opencode-go"],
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

Runtime state files (local only, `0600` permissions):
- `~/.omp/agent/smart-router-telemetry.json` — live EMA `tok/s` & error backoff
- `~/.omp/agent/smart-router-quota.json` — cached 5h/7d quota snapshot

---

## Architecture & Testing

```text
src/
├── index.ts       # OMP lifecycle hooks & /router slash command
├── catalog.ts     # Dynamic model scanner, free/promo detection, 2D (model, effort) priors
├── classifier.ts  # 0-token heuristic fast path + low-token disableReasoning classifier
├── quota.ts       # Gateway /v1/usage & omp usage fetcher + 5h/7d pacing math
├── scorer.ts      # Pure 2D (model, effort) & KV-cache prefill cost decision engine
├── storage.ts     # Atomic JSON persistence for config, telemetry, and quota cache
└── types.ts       # Shared types & constants
tests/
└── scorer.test.ts # Unit tests (catalog, KV-cache keep, escalation, 5h/7d quotas, gateway parsing)
```

Run tests with OMP's bundled Bun runtime:

```bash
BUN_BE_BUN=1 omp test
```

## License

MIT — see [LICENSE](LICENSE).
