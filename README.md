<div align="center">

<img src="assets/banner.svg" alt="omp-smart-router: prompt → difficulty d1–d5 → score → model + effort" width="880">

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![omp extension](https://img.shields.io/badge/omp-extension-6f42c1.svg)](https://github.com/can1357/oh-my-pi)

English · [中文](README.zh-CN.md)

</div>

An extension for [omp](https://github.com/can1357/oh-my-pi) that picks **the model and thinking effort for every prompt**. It is built for people who keep several AI plans in one terminal, so that easy questions don't burn frontier quota, hard ones don't land on weak models, and paid quota doesn't expire unused.

## ✨ Features

| | |
| :--- | :--- |
| 🎯 **Difficulty first** | A judge model rates each prompt d1–d5. A model must clear OMP's intelligence bar before cost counts. |
| 📊 **Plan-aware** | Subscription tokens cost quota × live 5h/7d pressure. Spare quota routes work one level up. |
| ♻️ **KV-cache aware** | Cache savings break ties within the eligible pool; a long context alone does not rule out a free route. |
| 🧩 **Easy asides stay put** | A quick question inside hard work keeps the current model. Easy subagents go cheap. |
| 🚀 **Mid-task escalation** | Tool errors, long-running easy tasks or context growth trigger one reassessment. |
| 🛡️ **Failover** | Blocked models and exhausted accounts are skipped. A successful fallback changes the active model without resending the failed request. |
| 🆓 **Free and promo models** | Rescanned every 10 min and preferred for d1–d3 when healthy, capable, and large enough for the request. Models that train on your data are off by default. |
| 📝 **Decision log** | Every route, override and outcome is logged locally. `/router log` summarizes them. |

## 🗺️ Routing at a glance

| | Difficulty | Min. intelligence | Effort floor | Typical choice\* |
| :---: | :--- | :---: | :---: | :--- |
| 🟢 | **d1** trivial | 15 | low | free model |
| 🟢 | **d2** routine | 25 | low | free model |
| 🟡 | **d3** several dependent steps | 38 | medium | capable free model, otherwise a qualifying paid model |
| 🟠 | **d4** difficult tradeoffs | 50 | high | frontier (e.g. Gemini Neon · high) |
| 🟣 | **d5** original reasoning | 58 | xhigh | strongest frontier model |

<sub>\* Dry run with Claude, ChatGPT/Codex, Google AI Pro and OpenCode Go signed in. Live choices also depend on quota, latency and context size.</sub>

## 🚀 Quick start

```bash
omp plugin marketplace add binkma-v/omp-smart-router
omp plugin install omp-smart-router@binkma-v
```

Restart omp and type `/router`. The router uses whichever providers are signed in.

<details>
<summary>Other ways to install</summary>

```bash
# as a plain extension (loaded at every start, kept by `omp update`)
git clone https://github.com/binkma-v/omp-smart-router.git ~/.omp/agent/extensions/smart-router

# for one session only
omp -e ./omp-smart-router/src/index.ts

# upgrade the plugin
omp plugin marketplace update binkma-v && omp plugin upgrade omp-smart-router@binkma-v
```

</details>

## ⌨️ Commands

| Command | |
| :--- | :--- |
| `/router` | Status, free models, quotas, last decision |
| `/router models` | Candidates with intelligence, tok/s and quota pressure |
| `/router scene [auto\|writing\|research\|science\|math\|code\|agentic\|general]` | Show or select the session scene without pinning a model |
| `/router aa` | Refresh Artificial Analysis scores and report coverage |
| `/router quota` | Refresh 5h / 7d / monthly usage |
| `/router dryrun <prompt>` | Where a prompt would go, without sending it |
| `/router log [days]` | Summary of recent decisions |
| `/router scan` | Refresh models and quotas; switch an unavailable active model when idle and unpinned |
| `/router pin` · `unpin` | Lock the model for this session |
| `/router on` · `off` | Turn routing on or off |

Both scene detection and model choice default to automatic. Two consecutive predictions of another specific scene change the active scene. For hard tasks and long contexts, a healthy model that still qualifies stays put. A manual model change suspends routing for this session on the next input or router command. `/router on` resumes; explicit `/router off` is global.

Short additions to a hard task that is still running or waiting for clarification keep its routing budget. An explicit new task is rated separately. Use OMP’s `/btw` for unrelated questions you want to keep out of the main conversation.

Set `sceneModels` to restrict router choices, e.g. `"sceneModels": {"writing": ["anthropic/claude-opus-5-5", "antigravity-cli/gemini-4-neon"]}`. This is not access control: an empty pool leaves the main model unchanged with a warning and blocks subagent dispatch.

Set `AA_API_KEY` or `aa.apiKey` for daily background refreshes (or point worker nodes at a shared mirror via `AA_SNAPSHOT_URL` / `aa.snapshotUrl`). The router supplements missing API dimensions with relative coding, agentic and science ranks from [AA public benchmarks](https://artificialanalysis.ai/leaderboards/models), matching exact variant IDs. These are not official indices. Writing uses legal, strategy and general scores as proxies. No local quality evaluations run.

## ⚙️ Configuration

Optional. Put only the keys you want to change in `~/.omp/agent/smart-router.json`:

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
<summary>All options</summary>

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `allowedProviders` | anthropic, openai-codex, antigravity-cli, opencode-go | Providers to choose from |
| `subscriptionProviders` | same | Billed by plan quota, not list price |
| `classifierModels` | `[]` = automatic | Judge models to try first |
| `allowTrainingModels` | `false` | Allow `*-contributor` models that train on requests |
| `cacheKeepContextTokens` | `16000` | Stronger d1–d2 cache protection among eligible candidates |
| `switchHysteresis` | `0.14` | Minimum gain before switching |
| `freeModelEffort` | `"max"` | Effort on free models |
| `lowUsageHours` | unset | Night hours counted at reduced demand |
| `midTaskEscalation` | 3 easy turns · 2 tool errors · 14k growth · 1 per prompt | Escalation triggers |
| `weights` | latency 1.0 · prefill 1.4 · output 0.9 · quota 0.75 | Cost-term weights |
| `decisionLog` | `true` | Keep the local decision log |
| `modelOverrides` | `{}` | Per model: `intelligence`, `baseTps`, `quotaWeight`, `disabled`, `free`, `freeWeight` (default 1; higher favors a qualifying free model) |

</details>

## 🔍 How it works

<details>
<summary><b>Rating</b>: the judge</summary>

- The judge sees the prompt excerpt plus metadata from up to four earlier turns. Raw history and tool output stay local. The timeout is 4.5 s.
- Judges are picked automatically: OMP-rated models with intelligence ≥ 35, ordered by measured latency plus quota cost.
  - A judge that fails cools down for 10 min, doubling on each repeat up to 6 h.
- If every judge fails, the router never guesses low: anything beyond an acknowledgement counts as d3.
- "continue" or "ok" keeps the current task's rating. Dropping a level takes two easier ratings in a row.

</details>

<details>
<summary><b>Scoring</b>: capability, latency, cache, quota</summary>

- **Expected cost per model × effort** adds up four terms:
  - the risk of failure;
  - latency, weighted ×1 → 0.15 from d1 to d5;
  - re-prefill on a switch, weighted ×1 → 0.1 from d1 to d5;
  - output and thinking tokens.

  Because the latency and re-prefill weights shrink, a long context never blocks an upgrade on hard work.
- **Billing:**
  - subscription providers cost quota weight × 5h/7d pressure;
  - other providers use list prices;
  - free models have no token cost.
- **Spare quota:** a provider below 0.9 pressure takes d2–d4 work one level up.
- **Easy aside** after a d4+ task: an independent d1–d2 question keeps the current model and effort without replacing the task. A new implementation does replace it. Unconfigured default/`task` subagents on d1–d3 start on the cheaper route. Subagents keep usable configured choices first and get backup providers for OMP's native retry.
- **Hysteresis** stops the router flapping between similar models.

</details>

<details>
<summary><b>Safety nets</b>: escalation, quota, failover</summary>

- **Escalation** (at most one per prompt):
  - two tool-error turns in a row;
  - an easy task still running after 3 turns;
  - 14k tokens of context growth, which triggers a reassessment at d4.
- **Quota:**
  - read from an omp auth-gateway (`/v1/usage`) or from `omp usage`;
  - weekly forecasts use the last 24 h of usage;
  - a 5h window at 96% or more, or an explicit rate limit, always wins.
- **Failover:**
  - policy errors quarantine the affected model for 24 h;
  - rate limits quarantine the model until the reported reset (20 min if no reset is reported); explicit account or plan limits also block other models on that provider;
  - scanning does not clear an active cooldown or resend a failed request.

</details>

## 🔒 Local data

Everything stays in `~/.omp/agent/` with `0600` permissions:

- `smart-router.json`: config
- `smart-router-telemetry.json`: speed, errors, quarantines
- `smart-router-quota.json`: quota cache
- `smart-router-cooldowns/`: provider account cooldowns observed from failed requests
- `smart-router-decisions.jsonl`: decision log, with the first 120 characters of each prompt. It rotates at 5 MB; set `"decisionLog": false` to turn it off.

## 🧪 Development

```bash
BUN_BE_BUN=1 omp test    # Bun runtime bundled with omp
```

`src/`: `index.ts` hooks and commands · `catalog.ts` model scan · `classifier.ts` judge · `scorer.ts` decision · `quota.ts` pacing · `decisions.ts` log · `storage.ts` files

## License

MIT, see [LICENSE](LICENSE).
