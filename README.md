# fresh-critic

A fresh-context adversarial code reviewer and deep architect extension for **[Pi](https://github.com/badlogic/pi-mono)** and **[OMP (Oh My Pi)](https://github.com/can1357/oh-my-pi)**.

After your main coding agent finishes a turn that edits files, `fresh-critic` launches a **fresh-context, read-only reviewer subprocess** (using a different local co-resident model or a cloud/frontier model) to adversarially probe the diff for real bugs, missed requirements, edge cases, and security flaws. On `VERDICT: FAIL`, it hands a concise list of concrete blockers back to your main model to fix and verify.

---

## Why Cross-Model Fresh-Context Auditing?

In controlled head-to-head testing (local 95B generator audited by 5 local models vs. a frontier ceiling across executable hidden-test bug hunts and blind-graded design/security tasks):

- **Self-critique scored `0%` frontier gap closure:** Asking the same model family to critique itself in a fresh context shared Draft 0's blind spots, rubber-stamped flawed designs, and introduced regressions.
- **Cross-family local co-resident auditing closed ~45–50% of the frontier gap:** Pairing a fast main model with a different-family co-resident local reviewer (e.g., a 30B auditor capped with `--thinking-token-budget 6144` so it never spirals inside `<think>`) caught real logic bugs and security gaps with zero model-swap latency.
- **Three harness guardrails matter as much as the model:**
  1. **Thinking-budget caps** on local reasoning auditors eliminate `<think>` truncation spirals.
  2. **Concise critiques (`≤ 5` blockers)** prevent the fixer model from overthinking and truncating.
  3. **Section-preservation instructions** stop the fixer from dropping written explanations when patching code.

---

## Features

- **Inline-First Context Bundling:** Embeds line-numbered changed non-test source files inline (bounded per reviewer context budget) so the critic skips redundant `read` turns and spends its turns running verification probes.
- **Zero-Token Deterministic Pre-Gate (<2s):** Runs `py_compile`, a fast built-in static bug-trap scanner (falsy-zero expiry, non-finite float / `bool`-as-`int` guards, non-constant-time secret comparison, SQLite nullable partition `IS`, unclamped backoff), and optional `.venv/bin/ruff`.
- **Cross-Model & Co-Resident Support:** Configure named reviewer presets, switch models live mid-session, and keep co-resident local models warm in memory across turns (optional `llama-swap` switchboard integration).
- **Configurable Rounds & Turn Limit:** Defaults to `1` review → fix round per turn (`/critic rounds 2`) and `16` reviewer turns per review (adjustable live via `/critic turns <1-100|default>` or one-shot `--turns <N>` on `/critic now` / `/critic deep`).
- **On-Demand Deep Escalation:** `/critic deep [paths...]` and `/deep-plan [--go] <task>` for escalated reviews or architectural plans with a stronger model.
- **Safe Guards:** No-ops in non-interactive / print / eval runs, prevents infinite critic ↔ fixer loops, defers auto-review while OMP to-dos or queued follow-ups are still open (reviewing once over the full diff when all to-dos finish), and cleanly cancels child process trees on abort or exit.

---

## Installation

### Pi (`@earendil-works/pi-coding-agent`)

Install directly from GitHub:

```bash
pi install git:github.com/ashe-wb/fresh-critic
```

Or copy [`extensions/pi/fresh-critic.ts`](./extensions/pi/fresh-critic.ts) into `~/.pi/agent/extensions/fresh-critic.ts`.

### OMP (`@oh-my-pi/pi-coding-agent`)

Copy [`extensions/omp/fresh-critic.ts`](./extensions/omp/fresh-critic.ts) into `~/.omp/agent/extensions/`:

```bash
mkdir -p ~/.omp/agent/extensions
curl -fsSL https://raw.githubusercontent.com/ashe-wb/fresh-critic/main/extensions/omp/fresh-critic.ts \
  -o ~/.omp/agent/extensions/fresh-critic.ts
```

> **Tip for continuous multi-step to-do execution:** Keep `todo.reminders: true` in `~/.omp/agent/config.yml` (OMP's default). `fresh-critic` automatically defers auto-review while any to-dos remain open (`critic:wait(N todo)`), preserves the baseline diff across continuations, and runs one full review once all to-dos are complete. If you manually trigger `/critic now` or `/critic deep` mid-list and it fails, the Fixer prompt preserves your existing to-do list and resumes remaining open items after applying fixes.

---

## Configuration

`fresh-critic` works out of the box with zero config (falling back to the active session model until you configure a cross-family reviewer). For real cross-model auditing, create:

- **Pi:** `~/.pi/agent/fresh-critic.json`
- **OMP:** `~/.omp/agent/fresh-critic.json`

### Example — Cloud / Frontier Reviewer

See [`examples/fresh-critic.cloud-frontier.json`](./examples/fresh-critic.cloud-frontier.json):

```json
{
  "defaultMode": "auto",
  "defaultReviewer": "frontier",
  "maxRounds": 1,
  "maxTurns": 16,
  "deepModel": "anthropic/claude-opus-4-6",
  "deepLabel": "Claude-Opus",
  "deepThinkingLevel": "high",
  "presets": {
    "frontier": {
      "spec": "google/gemini-2.5-pro",
      "label": "Gemini-Pro",
      "coresident": true,
      "inlineChars": 120000
    }
  }
}
```

### Example — Local Co-Resident Auditor (`llama-swap`)

See [`examples/fresh-critic.local-coresident.json`](./examples/fresh-critic.local-coresident.json) and [`examples/llama-swap-muse-auditor.yaml`](./examples/llama-swap-muse-auditor.yaml):

```json
{
  "defaultMode": "auto",
  "defaultReviewer": "muse",
  "maxRounds": 1,
  "maxTurns": 16,
  "deepModel": "sushi/STRML/DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
  "deepLabel": "DeepSeek-1214",
  "deepThinkingLevel": "medium",
  "switchboard": {
    "url": "http://127.0.0.1:8090",
    "providers": ["llama", "splash", "sushi"]
  },
  "presets": {
    "muse": {
      "spec": "splash/muse-glimmer-1.5-30b-auditor",
      "label": "Muse-30B",
      "coresident": true,
      "inlineChars": 36000
    }
  }
}
```

- `coresident: true` keeps the reviewer warm across turns and `/critic stop` (only unloading on explicit `/critic unload`).
- `inlineChars` bounds inline source embedding to fit smaller local auditor context windows (e.g., `36000` chars ≈ 9–10K tokens for a 32K auditor).
- `switchboard` is optional — omit it if you use cloud APIs, Ollama, vLLM, or LM Studio.

### Environment Overrides

| Variable | Purpose |
| --- | --- |
| `FRESH_CRITIC_CONFIG` | Custom path to `fresh-critic.json` |
| `FRESH_CRITIC_MODEL` | Override `defaultReviewer` (preset name or `provider/model-id`) |
| `FRESH_CRITIC_DEEP_MODEL` | Override `deepModel` for `/critic deep` and `/deep-plan` |
| `FRESH_CRITIC_ROUNDS` | Override default `maxRounds` (`1` or `2`) |
| `FRESH_CRITIC_MAX_TURNS` | Override default `maxTurns` for the reviewer (`1`–`100`, default: `16`) |
| `FRESH_CRITIC_SWITCHBOARD_URL` | Override optional switchboard base URL |
| `PI_BIN` / `OMP_BIN` | Explicit path to the `pi` or `omp` CLI binary |

---

## In-Harness Commands

| Command | Action |
| --- | --- |
| `/critic` | Show mode, active reviewer, max rounds, max turns, and last verdict |
| `/critic auto` | Auto-review completed turns that modified files (default) |
| `/critic always` | Auto-review every completed turn (including read-only analysis) |
| `/critic off` | Disable auto-review for the current session |
| `/critic model [preset\|provider/id]` | Switch reviewer model live (or list configured presets) |
| `/critic rounds [1\|2]` | Set max audit → fix rounds per turn (default: `1`) |
| `/critic turns [1-100\|default]` | Set max reviewer turns per review (default: `16`; alias: `max-turns`) |
| `/critic now [paths...] [--low\|--medium\|--high] [--turns N]` | Trigger a manual review immediately |
| `/critic deep [paths...] [--low\|--medium\|--high] [--turns N]` | Escalate review to configured `deepModel` |
| `/critic stop` | Cancel an in-flight review (keeps co-resident reviewer warm) |
| `/critic unload` | Cancel and unload the reviewer from your optional switchboard |
| `/critic reload` | Reload `fresh-critic.json` without restarting the session |
| `/deep-plan [--go] <task>` | Run `deepModel` in read-only mode to produce an implementation plan |

The status bar shows the live state at a glance: `critic:auto(muse)`, `critic:wait(3 todo)`, `critic:muse (t3/16)…`, `critic:auto(muse,r2,t24)`, or `critic:off`.

---

## Development & Verification

Requires Node.js 22+ (uses built-in TypeScript stripping — zero `npm install` needed):

```bash
npm test
```

## License

[MIT](./LICENSE)
