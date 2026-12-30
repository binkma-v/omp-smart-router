<div align="center">

<img src="assets/banner.svg" alt="omp-smart-router: difficulty, scene, quota &amp; KV-cache aware model routing for omp" width="880">

<br/>

[![License: MIT](https://img.shields.io/badge/license-MIT-2563eb.svg?style=flat-square)](LICENSE)
[![omp extension](https://img.shields.io/badge/omp-extension-7c3aed.svg?style=flat-square)](https://github.com/can1357/oh-my-pi)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-0f172a.svg?style=flat-square)](https://bun.sh)

**English** · [简体中文](README.zh-CN.md)

</div>

An extension for [omp](https://github.com/can1357/oh-my-pi) that automatically chooses the **model and thinking effort** for every prompt. Built for developers running multiple AI subscriptions in one terminal—so trivial turns don't burn frontier quota, hard reasoning never lands on weak models, long KV caches aren't needlessly broken, and paid quota doesn't expire unused.

---

## Terminal demo

<img src="assets/demo.gif" alt="OMP terminal recording: one session sends a trivial question to a free model and a multi-step fix to DeepSeek V4.1 Flash, escalates to Opus 5.5 at d4 and d5, then lowers effort on a new trivial question" width="880">

## ✨ Features

| | Feature | What it does |
| :---: | :--- | :--- |
| 🎯 | **Difficulty-first gating** | A fast judge rates each prompt `d1–d5`. Candidates must clear the intelligence floor before cost or speed breaks ties. |
| 🧭 | **Session scenes** | Tracks 7 domains (`general`, `code`, `agentic`, `writing`, `research`, `science`, `math`) automatically or via `/router scene`, independently of model routing. |
| 📈 | **AA benchmark blending** | Adjusts OMP baseline intelligence by each model's relative domain strength using the Artificial Analysis API + public benchmark ranks. |
| 📊 | **Live quota pacing** | Subscription turns cost `quotaWeight × 5h/7d pressure`; OpenCode Go also accounts for monthly allowance burn and peak pricing. Surplus quota promotes work one tier up. |
| ♻️ | **KV-cache & hard-task hold** | Protects active caches via hysteresis, keeps short follow-up constraints on the incumbent hard-task model/effort, and holds steady during long/hard sessions. |
| 🚀 | **Mid-task escalation** | Consecutive tool errors, slow easy turns, or sharp context growth trigger one mid-task reassessment while keeping difficulty and scene visible in the status bar. |
| 🛡️ | **Failover & replay guard** | Skips quarantined models and exhausted accounts, adds cross-provider fallbacks for subagents, and trims/summarizes Antigravity ACP replays under the 150 KB cap. |
| 🌐 | **Multi-machine AA mirror** | Run one lightweight `aa-mirror.ts` daemon on a gateway host and point worker nodes at `aa.snapshotUrl`—zero duplicated API keys or quota burn. |
| 🆓 | **Free & promo scanning** | Rescans every 10 min and routes healthy `d1–d3` turns to qualifying free models. Training-opt-in (`*-contributor`) models are excluded by default. |

---

## 🗺️ Routing at a glance

### Difficulty tiers

| | Tier | Min. intelligence | Effort floor | Typical choice\* |
| :---: | :--- | :---: | :---: | :--- |
| 🟢 | **d1** trivial | `15` | `low` | Qualifying free model (`max` effort) |
| 🟢 | **d2** routine | `25` | `low` | Qualifying free model (`max` effort) |
| 🟡 | **d3** multi-step | `38` | `medium` | Capable free model, else qualifying paid model |
| 🟠 | **d4** difficult tradeoffs | `50` | `high` | Frontier model (e.g. Gemini Neon · `high`) |
| 🟣 | **d5** original reasoning | `58` | `xhigh` | Strongest frontier model |

<sub>\* Typical choices with Claude, ChatGPT/Codex, Google AI Pro, and OpenCode Go signed in. Live routes also weigh domain delta, quota pressure, latency, and context size.</sub>

### Status bar anatomy

```text
# Normal route
router: d4 · auto/code/execution ↪ · keep-cache · anthropic/claude-opus-5-5:high (frontier)
        │    │    │    │         │   │             └─ chosen model:effort (tier)
        │    │    │    │         │   └─ stayed on the current model to protect the cache
        │    │    │    │         └─ continuing previous task
        │    │    │    └─ task phase (analysis / design / execution / verification / wrapup)
        │    │    └─ active scene domain
        │    └─ scene mode (auto/ or manual/)
        └─ rated difficulty (d1–d5)

# Mid-task escalation / failover (difficulty & scene are preserved, never overwritten)
router: d4 · manual/writing/analysis ↪ · escalated (tool_errors) · anthropic/claude-opus-5-5:high (frontier)
router: d3 · auto/code/analysis · recovered · anthropic/claude-opus-5-5:medium (frontier)
```

---

## 🧭 Session scenes & control

Scene selection and model routing are **two independent axes**, both automatic by default:

| User action | Scene selection | Model routing |
| :--- | :--- | :--- |
| Default (no command) | AI auto-detect (`auto/<domain>`) | Automatic |
| `/router scene writing` | Pinned to `manual/writing` | Still automatic (scored for `writing`) |
| `/router scene auto` | Back to AI auto-detect | Automatic (unless off/pinned) |
| `/model` manual switch | Preserved | Auto-suspended for this session (`router: off · manual model`) |
| `/router on` | Preserved | Resumes automatic routing |
| `/router off` | — | Globally disabled |

- **Sticky scenes**: auto-switching scenes requires two predictions of the same new domain with no other specific domain in between, so a quick side edit never flips a writing session. "Continue", short additions to a hard task, general questions and uncertain ratings neither count toward a switch nor cancel one.
- **Hard-task stability**: during high-difficulty or long-context sessions, a healthy incumbent that still qualifies stays put; short follow-up additions to an unfinished hard task keep its model and effort instead of downgrading. Use omp's native `/btw` for unrelated questions you want to keep out of main history.
- **Per-scene model pools**: restrict router candidates for specific scenes via `sceneModels` (e.g. limiting `writing` to your preferred prose models). Not an access control—if a pool has no usable model, the main model stays unchanged with a warning and subagent spawns are blocked.

### Task domains & Artificial Analysis profiles

The router blends each model's **relative domain strength** against its own AA general score into omp's intelligence baseline (default `capabilityBlend: 0.35`, capped at `±12` int points). A model omp has not rated yet uses the higher of its AA general score and the baseline of its older versions.

| Scene | Primary AA dimensions & benchmarks |
| :--- | :--- |
| `general` | Intelligence Index (`general`) |
| `code` | Coding (`FrontierCode 2.0`, `TerminalBench 4.1`), Agentic, Engineering |
| `agentic` | Agentic (`AutomationBench`, `AA Briefcase`, `TerminalBench 4.1`), Strategy |
| `writing` | Writing proxy (`legal`, `strategy`, `general`—AA has no dedicated writing board) |
| `research` | Science, Engineering, Strategy, Economics |
| `science` | Science (`Terminal-Bench Science`, `CritPt v2 Hard`, `HLE Diamond`) |
| `math` | Science, Engineering, General |

> Missing API dimensions (`coding`, `agentic`, `science` on the free AA tier) are calibrated from [AA public leaderboard](https://artificialanalysis.ai/leaderboards/models) raw benchmark ranks matched by **exact variant ID**—these are router-specific relative scores, not official AA indices. Manual `capabilities` overrides beat AA data; per-effort `intelligence` overrides beat both. No local quality evaluations are ever run.

---

## 🚀 Quick start

Install [omp](https://github.com/can1357/oh-my-pi) and sign in to at least one provider. Tested with **OMP 19.7.0**; earlier versions are not verified.

```bash
omp plugin marketplace add binkma-v/omp-smart-router
omp plugin install omp-smart-router@binkma-v
```

Restart `omp` and run `/router`. By default, all available providers are eligible, including metered APIs. Set `allowedProviders` before your first prompt if you want routing restricted to specific accounts.

<details>
<summary>Other installation & upgrade methods</summary>

```bash
# Install as a plain extension (auto-loaded on every start, preserved across `omp update`)
git clone https://github.com/binkma-v/omp-smart-router.git ~/.omp/agent/extensions/smart-router

# Try for a single session
omp -e ./omp-smart-router/src/index.ts

# Upgrade the marketplace plugin
omp plugin marketplace update binkma-v && omp plugin upgrade omp-smart-router@binkma-v
```

</details>

---

## ⌨️ Commands

| Command | Description |
| :--- | :--- |
| `/router` | Status report: scene, router state, free models, live quotas, last decision |
| `/router scene [auto\|<domain>]` | Inspect or set the session scene (`general`, `code`, `agentic`, `writing`, `research`, `science`, `math`) |
| `/router models` | Candidate table with effective intelligence, source, tok/s, quota pressure, and context window |
| `/router dryrun <prompt>` | Preview classification, scene, model, and effort without running the task |
| `/router aa` | Force-refresh Artificial Analysis scores (from `snapshotUrl` or `apiKey`) and report match counts |
| `/router quota` | Refresh 5h / 7d / monthly usage windows |
| `/router scan` | Refresh models and quotas; switch away from an unavailable active model when idle and unpinned |
| `/router log [days]` | Summarize recent routing decisions, overrides, escalations, and outcomes |
| `/router pin` · `unpin` | Lock or unlock the current model for this session |
| `/router on` · `off` | Enable (clears session manual-model off) or globally disable routing |

---

## ⚙️ Configuration

Zero config required. Put only the keys you want to override in `~/.omp/agent/smart-router.json`. If the file can't be read or isn't a JSON object, routing pauses with a warning until you fix it; the router never overwrites it.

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
<summary><b>All configuration options</b></summary>

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `enabled` | `true` | Global router on/off switch |
| `allowedProviders` | `[]` (all available) | Non-empty list restricts providers eligible for routing |
| `subscriptionProviders` | `anthropic`, `openai-codex`, `antigravity-cli`, `opencode-go` | Estimate plan burn rather than a dollar bill; remove a provider here if you use its metered credentials |
| `maxTaskQuotaFraction` | `0.5` | Maximum predicted share of the full 5h quota for an automatic switch when calibrated; not a runtime spending cap |
| `quotaCalibrationUrl` | local broker | Trusted same-account mirror, e.g. `http://192.0.2.10:4001/smart-router-rates.json` |
| `opencodeGoPlan` | `"go"` | OpenCode Go tier (`"go"`, `"go-plus"`, `"go-teams"`) for monthly allowance burn |
| `classifierModels` | `[]` (auto) | Try usable judges in this order, each with its own timeout. If none are usable, pick one automatically. |
| `allowTrainingModels` | `false` | Allow `*-contributor` models that opt in to training |
| `cacheKeepContextTokens` | `16000` | Context threshold for stronger `d1–d2` cache protection among eligible candidates |
| `switchHysteresis` | `0.14` | Minimum relative score gain required to switch off a healthy qualifying model |
| `freeModelEffort` | `"max"` | Target effort on free reasoning models (clamped to each model's max) |
| `lowUsageHours` | unset | Off-peak hours weighted at reduced expected burn (`timeZone`, `startHour`, `endHour`, `weight`) |
| `antigravityUsageCommand` | newest `~/.omp/antigravity-cli/bin/*/agy usage --json` | Command printing Antigravity group quotas (Gemini vs Claude/GPT limits); set an `ssh` command when Antigravity is signed in on another host, `[]` to disable |
| `midTaskEscalation` | 3 easy turns · 2 tool errors · 14k growth · 1/prompt | Mid-task escalation thresholds |
| `antigravityReplay` | enabled · 135 KB cap · 3 recent turns | Stage 1–3 replay pruning & far-history summarization for Antigravity ACP |
| `weights` | latency `1.0` · prefill `1.4` · output `0.9` · quota `0.75` | Cost-function weights |
| `aa` | `{ refreshIntervalMs: 86400000 }` | `apiKey` (or `$AA_API_KEY`), `snapshotUrl` (or `$AA_SNAPSHOT_URL`, takes precedence), `refreshIntervalMs` |
| `taskProfiles` | built-in 7 domains | Partial per-domain AA capability weight overrides |
| `capabilityBlend` | `0.35` | Fraction of AA relative delta blended onto omp intelligence (capped at `±12`) |
| `sceneModels` | unset | Per-scene exact `provider/id` candidate allowlists |
| `decisionLog` | `true` | Write local decision history to `smart-router-decisions.jsonl` |
| `modelOverrides` | `{}` | Per-model overrides: `intelligence`, `capabilities`, `baseTps`, `quotaWeight`, `disabled`, `free`, `freeWeight` |

</details>

<details>
<summary><b>Multi-machine AA snapshot mirror (Tailscale / LAN)</b></summary>

When running `omp` on multiple machines, only one gateway host needs an `aa.apiKey`. Run the bundled read-only mirror daemon on that host:

```bash
# On the gateway host (bound to your Tailscale/LAN IP, never public)
# Replace 192.0.2.10 (documentation-only) in both examples with your private IP.
BUN_BE_BUN=1 omp ~/.omp/agent/extensions/smart-router/src/aa-mirror.ts --bind=192.0.2.10:4001
```

Endpoints:
- `GET /smart-router-aa.json` — cached `AaSnapshot` JSON (auto-refreshed every 24h, synced with disk)
- `GET /health` — `{ ok, models, webMatches, fetchedAt }`

On worker machines, omit `apiKey` and point `smart-router.json` (or `$AA_SNAPSHOT_URL`) at the mirror:

```json
{
  "aa": {
    "snapshotUrl": "http://192.0.2.10:4001/smart-router-aa.json"
  }
}
```

</details>

---

## 🔍 How it works

```mermaid
flowchart LR
  P[Prompt] --> J[Fast Judge<br/>d1–d5 · domain · phase]
  J --> S[Session Scene<br/>sticky auto / manual]
  S --> F[Eligibility Gate<br/>int floor · ctx · pool · health]
  F --> C[Score Candidates<br/>AA delta · latency · KV cache · quota]
  C --> R[Model + Effort]
  R -.->|tool errors / overflow / ctx growth| E[Mid-task Escalation]
  E -.-> F
```

<details>
<summary><b>Rating</b> — the judge & continuation rules</summary>

- Sends only a bounded prompt excerpt plus structured metadata from up to four recent turns; raw conversation history and tool outputs stay local. Timeout is `4.5 s`.
- Judges are chosen automatically from omp-rated models with intelligence ≥ `35`, ranked by measured latency plus quota cost. Failed judges cool down for `10 min`, doubling per repeat up to `6 h`.
- If all judges fail, non-trivial prompts default to `d3`—never guessing low.
- Continuations (`continue`, `ok`) inherit the active task; stepping down a difficulty tier requires two routine easier turns in a row; short constraints sent during an unfinished hard task hold the active model and effort.

</details>

<details>
<summary><b>Scoring</b> — capability, latency, cache, quota</summary>

- **Expected cost per `(model, effort)`** combines four terms: failure risk, latency (weight scales `×1 → ×0.15` from `d1` to `d5`), cold re-prefill (`×1 → ×0.1`), and output + thinking tokens—so long contexts never block hard-task upgrades.
- **Billing**: subscription weights start with the list price per million tokens (10% input, 5% cache writes or input, 80% cache reads, 5% output) raised to 0.75. Missing prices use model profiles. OpenCode Go allowances and manual `quotaWeight` overrides take priority. Metered providers use list prices; free models have zero token cost.
- **Task budgets**: `/router dryrun` shows projected requests, list-price equivalent and calibrated quota shares when known. Local successful tasks inform request counts by kind and difficulty. Forecasts include cold switches, repeated cache reads, tool input and generation. Above 10% of remaining quota, the penalty grows; above 25%, a lower-burn qualifying candidate takes priority. The router avoids switching into a model predicted to exhaust the remaining quota or exceed the task cap.
- **Calibration**: hourly, the router reads 14 days of local broker history. It requires at least three consistent single-account, single-model intervals per window, skipping resets, saturated readings and ambiguous spend. Without reliable data it does not invent a quota percentage.
- **Sharing**: on a trusted private network only, add `--share-quota-rates` to the `aa-mirror.ts` command and set `quotaCalibrationUrl` on clients sharing that subscription. This unauthenticated endpoint is off by default. It exposes model names, aggregate rates, sample counts and refresh time, not accounts, hosts, prompts or raw usage. Clients retain cached rates for up to 24 hours during outages.
- **Spare quota**: a provider below `0.9` pressure routes `d2–d4` work one difficulty level higher.
- **Cursor**: Grok, Composer and Auto count as plan quota; every other Cursor model is billed at list price (borrowed from the same model on another provider when omp has none) and is used only when no free or subscription model qualifies. The two usage pools are tracked separately.
- **Subagents**: preserve healthy configured selectors first, route unconfigured `d1–d3` default/`task` children cheaply, and append one fallback per backup provider for omp's native retry.

</details>

<details>
<summary><b>Safety nets</b> — escalation, quota, failover, replay trimming</summary>

- **Escalation** (at most once per prompt): 2 consecutive tool-error turns, an easy task still running after 3 tool turns, or `+14k` context growth (reassessed at `d4`).
- **Quota**: reads from omp `auth-gateway` (`/v1/usage`) or `omp usage`; weekly forecasts use rolling 24h burn; a 5h window ≥ `96%` or an explicit rate limit always triggers protection.
- **Failover**: an unavailable model (403/404, not found, data-policy block) is quarantined for `24 h`, any other HTTP 400 or a prompt-moderation refusal for `10 min`, and context overflow not at all; rate limits quarantine until the reported reset (`20 min` fallback); account/plan limits cool down the entire provider. Failed requests are never automatically resent.
- **Antigravity ACP replay guard**: adapts replays above the `150 KB` ACP limit via non-destructive pruning, far-history summarization, and prefix locking.

</details>

---

## FAQ

**What leaves my machine when the router classifies a request?** The selected judge provider receives a bounded prompt excerpt and structured metadata from up to four recent turns, not the raw transcript or tool outputs. This also applies to `/router dryrun`. Main model requests and optional Antigravity replay handling are separate.

**Can the router use paid APIs?** Yes. `subscriptionProviders` changes the router's cost estimate, not your provider's billing. Metered APIs can bill judge calls as well as main model requests. Use `allowedProviders` to exclude accounts you don't want the router to select.

**Does `keep-cache` mean I was charged at the cached rate?** No. It means the router stayed on the incumbent to avoid an unnecessary switch. Actual cache hits and billing are decided by the provider.

## 🔒 Local data

All files live in `~/.omp/agent/` with `0600` permissions:

| File | Purpose |
| :--- | :--- |
| `smart-router.json` | User configuration overrides |
| `smart-router-aa.json` | Cached Artificial Analysis API + public benchmark snapshot |
| `smart-router-telemetry.json` | Live EMA tok/s, TTFT, judge latencies, error streaks, and quarantines |
| `smart-router-quota.json` | Cached 5h/7d quotas, gateway model list, and OpenCode Go allowances |
| `smart-router-cooldowns/` | Provider-wide account cooldowns observed from failed requests |
| `smart-router-decisions.jsonl` | Local decision log (first 120 chars per prompt; rotates at 5 MB; disable via `"decisionLog": false`) |

---

## 🧪 Development

```bash
BUN_BE_BUN=1 omp test    # uses the Bun runtime bundled with omp
```

| Module (`src/`) | Responsibility |
| :--- | :--- |
| `index.ts` | omp lifecycle hooks, session scenes, status bar, and `/router` commands |
| `classifier.ts` | Fast judge selection, difficulty/domain/phase rating, and follow-up hold |
| `scorer.ts` | Eligibility gating, AA domain blending, cost scoring, hysteresis, and escalation |
| `catalog.ts` | Model discovery, free/promo detection, and live quota pressure updates |
| `aa.ts` · `aa-web.ts` | AA API pagination, public leaderboard rank calibration, and `snapshotUrl` import |
| `aa-mirror.ts` | Standalone read-only HTTP mirror daemon for sharing AA snapshots across machines |
| `quota.ts` · `allowance.ts` | 5h/7d quota polling, burn forecasting, and OpenCode Go monthly/peak pricing |
| `antigravity-context.ts` | Antigravity ACP 150 KB replay pruning, summarization, and prefix locking |
| `decisions.ts` · `storage.ts` · `types.ts` | Decision logging, atomic `0600` persistence, and shared types |

## License

MIT — see [LICENSE](LICENSE).
