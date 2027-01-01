# Kimi Coding models for DeepSeek Harness

[![npm](https://img.shields.io/npm/v/dsh-kimi-coding-models.svg)](https://www.npmjs.com/package/dsh-kimi-coding-models)
[![license](https://img.shields.io/github/license/BeetMan/dsh-kimi-coding-models.svg)](https://github.com/BeetMan/dsh-kimi-coding-models/blob/main/LICENSE)

A DeepSeek Harness bundle that keeps your profile's `kimi-coding` route in step with Kimi Coding's live model catalog, lets you set per-model limits, and shows your subscription quota — in Settings and beside the chat input.

## Features

- **Live catalog sync** — compare the `kimi-coding` route against Kimi Coding's published models; sync manually, on startup, or on a configurable interval. Removals are confirmed before anything is written.
- **Per-model limits** — edit each model's context window and output cap in a table. Unchanged fields inherit the catalog values; pinned models survive a sync even if the catalog drops them. Models announced for retirement are marked **Retiring soon** with a link to the official notice. A catalog check marks missing models **Delisted** and warns that calls may fail.
- **Subscription quota** — 5-hour rolling plus weekly or monthly quota cards, with large percentages, reset countdowns, sampled trend sparklines and a pace-based exhaustion estimate. The cards change tone as usage climbs.
- **Chat quota pill** — a compact indicator beside the chat input while the conversation uses `kimi-coding`. Pick one of **nine styles** in the Appearance tab, preview every style live, and open its detail popover for both windows.
- **Tabbed settings** — **Overview**, **Models**, **Appearance**, **Settings** and **About**; the header carries a live status chip and unsaved changes stay visible with sticky save bars.
- **Agent tools** — `kimi_coding_models`, `kimi_coding_usage` and `kimi_coding_model_settings`, sharing the same Host operations as the UI.
- **English and Chinese UI.**

## Requirements

- DeepSeek Harness `>= 0.4.0-rc.1`
- A profile using `@deepseek-ai/dsh-llm-pi-ai` with a `kimi-coding` route
- A Kimi Coding subscription credential referenced by `KIMI_CODING_API_KEY` (or your configured reference)

## Installation

**From npm:**

```sh
dsh plugin --profile <profile> add dsh-kimi-coding-models
```

**From GitHub** (the package has no build step):

```sh
dsh plugin --profile <profile> add github:BeetMan/dsh-kimi-coding-models
```

Replace `<profile>` with the profile you run (`desktop` for the desktop app, `web` for `dsh web`). The command installs and enables the bundle in one step; restart DeepSeek Harness (or `dsh web`) afterwards.

**Without the command line:** open **Plugins → Add plugin** in DeepSeek Harness, enter the package name or GitHub source above, then choose **Install** and **Enable now**.

**During development**, install this directory through **Plugins → Add plugin** or the plugin manager's local-directory bundle installation.

For local tests, run `npm install` and then `npm test`. The Settings tests use React and its test renderer as development dependencies. The Host integration test also needs a DSH runtime.

## Usage

Open **Settings → Kimi Coding**:

| Tab | What you can do |
| --- | --- |
| **Overview** | Read the quota cards, refresh quota, **Check for updates** and **Sync models now**. |
| **Models** | Edit context windows and output caps; review the catalog comparison from your last check; pin models; see retiring-soon and delisted status warnings. |
| **Appearance** | Toggle the chat pill, choose a style from the live preview cards, toggle its border. |
| **Settings** | Platform preset, catalog and quota endpoints, route base URL, credential reference, default output cap, startup and interval sync. |
| **About** | Package facts, links to the repository, docs and npm, and **Copy diagnostics** (hosts only, no secrets). |

The chat pill's popover also has a tuning button that jumps straight to the Kimi Coding settings. When a save collides with a change made elsewhere, the conflict notice offers **Overwrite with my changes** or **Discard my draft** — the draft is never silently lost.

### Sync models

1. Select **Check for updates** to compare the live catalog without writing.
2. Select **Sync models now** to write every published model into the route configuration. If the sync would remove models no longer published, confirm it explicitly.
3. Optional: enable **Sync when DSH starts** or set an interval sync (1–10080 minutes; `0` disables it).

### Chat quota pill

The pill is visible only while the active conversation uses the `kimi-coding` provider. Choose any of the nine styles — **badge**, **plain text**, **dual progress bars**, **dual progress rings**, **concentric rings**, **progress ring**, **single progress bar**, **status dot** or **trend sparkline** — from the Appearance tab; every style is drawn with sample data before you pick it. Refresh in the popover or wait for the one-minute auto refresh while visible.

### Agent tools

```text
kimi_coding_models({})
kimi_coding_models({ apply: true })
kimi_coding_usage({})
kimi_coding_model_settings({})
```

| Tool | Purpose |
| --- | --- |
| `kimi_coding_models` | Read the live catalog and compare it with this profile's route; `apply: true` writes the synced list. |
| `kimi_coding_usage` | Read the 5-hour rolling and weekly or monthly subscription quota, with trend and exhaustion estimates. Pass `force: true` to bypass the 60-second cache. |
| `kimi_coding_model_settings` | List the route's models and their limits; supply `{ models: [{ id, contextWindow?, maxTokens? }] }` to change them. |

See [the detailed behavior and limitations](https://github.com/BeetMan/dsh-kimi-coding-models/blob/main/docs/DETAIL.md) for the full setup, quota data flow and advanced settings.

## Privacy

Only normalized model and quota fields cross the plugin's Host/Client boundary. API keys are resolved through DSH credentials and are never returned to the browser or included in tool output. Account identifiers and wallet metadata from the upstream quota response are discarded. Quota history is stored locally under `~/.dsh/kimi-coding-quota-history`.

## Disclaimer

This is an independent, community-made plugin and is **not affiliated with or endorsed by Moonshot AI (月之暗面)**. "Kimi" and related names are trademarks of their respective owners. The plugin only calls the Kimi Coding API endpoints you configure, using your own subscription credential.

## License

[MIT](https://github.com/BeetMan/dsh-kimi-coding-models/blob/main/LICENSE)
