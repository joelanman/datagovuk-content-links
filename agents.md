# AGENTS.md — datagovuk-links

A link checker for [data.gov.uk](https://www.data.gov.uk/) content pages.

## Project overview

Scans Markdown content files in `datagovuk_find/` (a git submodule), then runs a 3-step pipeline:

1. **HTTP checks** — Fetches every external URL found in content. Falls back to Chromium via Playwright for pages that return 403 (Cloudflare JS challenges).
2. **LLM freshness checks** — Feeds each live page's text to a local LLM to detect superseded or archived content.
3. **Reports** — Writes results as JSON and renders an HTML report via Nunjucks.

## Quick start

```bash
npm start              # Full check (HTTP + LLM + reports)
npm run http           # HTTP checks + reports (skip LLM)
npm run llm            # LLM checks + reports (skip HTTP, use cached pages)
npm run report         # Regenerate HTML from existing JSON report
npm run check -- path/to/some.md   # Check a single file
npm run clear-cache              # Delete cached page texts and LLM results
```

## Requirements

- **Node.js** — runtime
- **LM Studio** (or compatible OpenAI-compatible API) running at `http://localhost:2234` with model `lmstudio-community/Qwen3.5-4B-Q4_K_M-nothink`
- **Playwright + Chromium** for browser fallback on blocked pages

## Key files

| Path | Role |
|------|------|
| `index.js` | CLI entry point |
| `lib/index.js` | Orchestrator: wires CLI, config, and all 3 steps |
| `lib/config.js` | All configuration (paths, concurrency, LLM model, timeouts) |
| `lib/content.js` | Reads and parses `.md` files, extracts URLs and frontmatter |
| `lib/http.js` | HTTP fetcher with browser fallback and page-text extraction |
| `lib/llm.js` | LLM client: prompts a local model to classify page freshness |
| `lib/report.js` | JSON and HTML report generation |
| `templates/report.njk` | Nunjucks template for the HTML report |
| `output/` | Generated reports and CSS |

## Architecture notes

- **External URLs** come from two sources in each `.md` file: YAML frontmatter (`websites[].url`) and Markdown link syntax (`[text](url)`).
- **Local LLM** is called via a JSON-mode API. The prompt asks for `CURRENT`, `SUPERSEDED`, `ARCHIVED`, or `UNCLEAR`. Responses are cached in `tmp/llm-cache.json`.
- **Browser fallback** uses Playwright with Chrome (`headless: true`). It only runs on URLs that failed the plain HTTP check (403/error).
- **Report grouping** in the HTML report organizes issues by collection (e.g. `collections/education/...` → "Education") and page, with badge colours for status.
- **HTML report** is generated automatically as part of step 3. Use `npm run report` to regenerate it from an existing JSON report.

## Style conventions

- **Naming** — Use simple, readable names for variables and functions. Prefer `listCollections` over `lsCol`, `page` over `p`.
- **Clarity over cleverness** — Use simple flows and techniques. Avoid dense functional patterns like `.reduce` when a simple loop or `.map`/`.filter` chain is more readable. Avoid too many operations in one line.
- **Think in context** — When making a change, consider the wider codebase. Would changing multiple files at once keep things more cohesive and simpler than changing a single file in isolation?

## Caching

- `tmp/llm-page-texts/` — downloaded HTML (`.html`) per URL, saved during HTTP checks. Use `npm run llm` to skip fetching and reuse cached HTML.
- `tmp/llm-cache.json` — LLM classification results keyed by URL.
- `npm run clear-cache` wipes both. Next run will re-check everything fresh.
