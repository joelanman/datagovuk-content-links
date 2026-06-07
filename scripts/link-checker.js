#!/usr/bin/env node

/**
 * Link checker for data.gov.uk Find content files.
 *
 * Checks:
 *   Step 1 – HTTP health: status codes, redirects, broken links
 *   Step 2 – LLM freshness: asks a local LLM whether each linked resource
 *             has been superseded
 *   Step 3 – Local files: verifies visualisation-data JSON/CSV exist on disk
 *
 * Usage:
 *   node scripts/link-checker.js [--no-llm] [--no-cache] [--json [path]] [--file <path>]
 *
 *   --no-llm      Skip LLM checks (Steps 1 & 3 only)
 *   --no-cache    Skip LLM cache (re-check all URLs fresh)
 *   --json <path> Write a JSON report (default: link-check-report.json)
 *   --file <path> Check a single .md file only
 *   --help        Show help
 *
 * Prerequisites:
 *   - A local LLM with an OpenAI-compatible API on http://localhost:2234
 *   - Node 18+ (uses built-in fetch)
 */

const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const matter = require("gray-matter");
const TurndownService = require("turndown");
const JSON5 = require("json5");
let playwright = null;
try {
  playwright = require("playwright");
} catch {
  // Playwright not installed — browser fallback disabled
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

// ─── Configuration ──────────────────────────────────────────────────────────

const CONTENT_ROOT = path.resolve(__dirname, "..", "datagovuk_find", "app", "content");
const DATA_ROOT = path.resolve(CONTENT_ROOT, "data");
const LLM_URL = "http://localhost:2234/v1/chat/completions";
const LLM_MODEL = "lmstudio-community/Qwen3.5-4B-Q4_K_M-nothink";
const MAX_CONCURRENT_HTTP = 8;
const HTTP_RATE_DELAY_MS = 200;
const MAX_CONCURRENT_LLM = 1;
const HTTP_TIMEOUT_MS = 10_000;
const BROWSER_TIMEOUT_MS = 15_000;
const LLM_TIMEOUT_MS = 60_000;
const LLM_CACHE_FILE = path.resolve(__dirname, "..", "tmp", "llm-cache.json");
const LLM_PAGE_TEXTS_DIR = path.resolve(__dirname, "..", "tmp", "llm-page-texts");
const MAX_PAGE_TEXT_LENGTH = 4000;

// ─── Argument parsing ────────────────────────────────────────────────────────

const { values: flags } = parseArgs({
  options: {
    help:    { type: "boolean" },
    "no-llm":   { type: "boolean" },
    "no-http":  { type: "boolean" },
    "no-cache": { type: "boolean" },
    file:       { type: "string" },
    json:       { type: "string", default: "" },
  },
  strict: false,
});

// Default JSON report path: if --json passed with a value, use it;
// if --json passed without a value, use the default filename;
// in single-file mode, no report unless explicitly requested.
const jsonReportPath =
  flags.json !== undefined
    ? (flags.json || "link-check-report.json")
    : flags.file
      ? null
      : "link-check-report.json";

if (flags.help) {
  console.log(`
Usage: node scripts/link-checker.js [--no-llm] [--no-cache] [--json <path>] [--file <path>]

  --no-llm      Skip LLM checks (Steps 1 & 3 only)
  --no-cache    Skip LLM cache (re-check all URLs fresh)
  --json <path> Write a JSON report (default: link-check-report.json)
  --file <path> Check a single .md file only
  --help        Show this help
  `.trim());
  process.exit(0);
}

// ─── Utilities ───────────────────────────────────────────────────────────────

function fileToUrl(file) {
  return "https://www.data.gov.uk/" + file.replace(/\.md$/, "");
}

function findFilesInDir(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...findFilesInDir(fullPath));
    } else if (entry.name.endsWith(".md")) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractMarkdownUrls(body) {
  // named groups: linkText = what's inside [ ], url = what's inside ( )
  const linkPattern = /\[(?<linkText>[^\]]*)\]\((?<url>[^)]+)\)/g;
  const urls = [];
  for (const { groups } of body.matchAll(linkPattern)) {
    if (/^https?:\/\//i.test(groups.url)) {
      urls.push({ url: groups.url, linkText: groups.linkText });
    }
  }
  return urls;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Tiny concurrency limiter — always keeps N tasks in flight. */
function pLimit(concurrency) {
  const queue = [];
  let active = 0;
  const next = () => {
    if (queue.length > 0 && active < concurrency) {
      active++;
      queue.shift()();
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      const run = () => {
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      };
      queue.push(run);
      next();
    });
}

async function fetchUrl(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-GB,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
      },
    });
    clearTimeout(timer);

    let body = null;
    if (response.ok) {
      try {
        body = await response.text();
      } catch {
        // body stays null
      }
    }

    return { status: response.status, finalUrl: response.url, body };
  } catch (error) {
    clearTimeout(timer);
    return {
      status: error.name === "AbortError" ? "TIMEOUT" : "ERROR",
      finalUrl: url,
      body: null,
      error: error.message,
    };
  }
}

// ─── Browser fallback for Cloudflare JS challenges ──────────────────────

let _browser = null;
let _browserWarmedUp = false;

async function getBrowser() {
  if (_browser) return _browser;
  if (!playwright) return null;
  _browser = await playwright.chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  return _browser;
}

async function warmupBrowser() {
  if (_browserWarmedUp || !playwright) return;
  const browser = await getBrowser();
  if (!browser) return;
  const page = await browser.newPage();
  await page.close();
  _browserWarmedUp = true;
}

async function fetchUrlWithBrowser(url) {
  const browser = await getBrowser();
  if (!browser) return { status: "ERROR", finalUrl: url, body: null, error: "Playwright not available" };

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();

  try {
    const response = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: BROWSER_TIMEOUT_MS,
    });

    // Let Cloudflare JS challenges resolve
    await page.waitForTimeout(2000);

    const status = response ? response.status() : 200;
    const finalUrl = page.url();
    let body = null;

    try {
      body = await page.content();
    } catch {
      // body stays null
    }

    return { status, finalUrl, body, viaBrowser: true };
  } catch (error) {
    return {
      status: "ERROR",
      finalUrl: url,
      body: null,
      error: error.message,
      viaBrowser: true,
    };
  } finally {
    await context.close();
  }
}

async function closeBrowser() {
  if (_browser) {
    await _browser.close();
    _browser = null;
  }
}

function extractPageText(html) {
  // Strip noise before markdown conversion
  const cleaned = html
    .replace(/<(script|style|noscript|iframe|svg|nav)[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*\/>/g, "");
  return turndown
    .turndown(cleaned)
    // Strip turndown backslash escapes — we're feeding text to an LLM, not rendering markdown
    .replace(/\\([*_\[\]()`#+.~|<>!-])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_PAGE_TEXT_LENGTH);
}

function loadLlmCache() {
  try {
    if (fs.existsSync(LLM_CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(LLM_CACHE_FILE, "utf8"));
    }
  } catch { /* ignore corrupt cache */ }
  return {};
}

function saveLlmCache(cache) {
  const dir = path.dirname(LLM_CACHE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(LLM_CACHE_FILE, JSON.stringify(cache, null, 2));
}

/** Throw a fatal LLM error — exits the entire script. */
function throwLlmError(message, url, evidence) {
  const err = new Error(message);
  err.llmError = true;
  err.url = url;
  err.evidence = evidence;
  throw err;
}

async function askLlm(context, retries = 2) {
  // Keep prompt extremely compact — the 19GB model barely fits in 32GB RAM
  const todayDate = new Date().toISOString().slice(0, 10);
  const prompt = `Output ONLY valid JSON, no other text. Is this page still the current version? Today's date: ${todayDate}. URL: ${context.url}
Stale signals: "not the latest","superseded","replaced","archived","historic".
Legislation.gov.uk "/enacted" → SUPERSEDED, newUrl=URL without "/enacted".

PAGE TEXT (${context.collectionTitle}):
${context.pageText}

{"status":"CURRENT|SUPERSEDED|ARCHIVED|UNCLEAR","evidence":"<quote>","newUrl":null}`;

  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

    try {
      const response = await fetch(LLM_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: LLM_MODEL,
          messages: [{ role: "user", content: prompt }],
          response_format: { type: "json_object" },
          max_tokens: 256,
          temperature: 0,
          cache_prompt: false,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!response.ok) {
        lastError = `API returned ${response.status}`;
        if (attempt < retries) {
          await delay(1000 * (attempt + 1));
          continue;
        }
        throwLlmError(lastError, context.url, lastError);
      }

      let rawText;
      try {
        rawText = await response.text();
      } catch {
        lastError = "Failed to read LLM response body";
        if (attempt < retries) { await delay(1000 * (attempt + 1)); continue; }
        throwLlmError(lastError, context.url, lastError);
      }

      let json;
      try {
        json = JSON5.parse(rawText);
      } catch {
        lastError = `LLM returned non-JSON: ${rawText.slice(0, 200)}`;
        if (attempt < retries) { await delay(1000 * (attempt + 1)); continue; }
        throwLlmError(lastError, context.url, lastError);
      }

      // Handle API-level errors (e.g. {"error": "model not found"})
      if (json.error) {
        lastError = `API error: ${typeof json.error === 'string' ? json.error : JSON.stringify(json.error)}`;
        if (attempt < retries) { await delay(1000 * (attempt + 1)); continue; }
        throwLlmError(lastError, context.url, lastError);
      }

      const content = json.choices?.[0]?.message?.content;
      if (!content) {
        lastError = `LLM response missing choices/content: ${rawText.slice(0, 200)}`;
        if (attempt < retries) { await delay(1000 * (attempt + 1)); continue; }
        throwLlmError(lastError, context.url, lastError);
      }

      let result;
      try {
        result = JSON5.parse(content);
      } catch {
        lastError = `LLM content not valid JSON: ${content.slice(0, 200)}`;
        if (attempt < retries) { await delay(1000 * (attempt + 1)); continue; }
        throwLlmError(lastError, context.url, lastError);
      }

      return {
        status: result.status || "UNCLEAR",
        evidence: result.evidence || "",
        newUrl: result.newUrl || null,
      };
    } catch (error) {
      clearTimeout(timer);
      // Re-throw fatal LLM errors immediately
      if (error.llmError) throw error;

      lastError = error.message;
      if (attempt < retries) {
        const backoffMs = 1000 * (attempt + 1);
        process.stdout.write(` (retry in ${backoffMs / 1000}s...)`);
        await delay(backoffMs);
      }
    }
  }

  // All retries exhausted on a network/timeout error
  throwLlmError(lastError || "unknown", context.url, lastError || "unknown");
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Collect all unique external URLs from a list of records. */
function collectUniqueUrls(records) {
  const urls = [];
  for (const record of records) {
    for (const urlEntry of record.externalUrls) {
      urls.push(urlEntry.url);
    }
  }
  return [...new Set(urls)];
}

/** Find all records that reference a given URL. */
function findRecordsForUrl(records, url) {
  return records.filter(record =>
    record.externalUrls.some(urlEntry => urlEntry.url === url)
  );
}

function httpStatusIcon(result) {
  if (result.status === "TIMEOUT" || result.status === "ERROR") return "❌";
  if (result.status === 403) return "🚫";
  if (result.status >= 400) return "❌";
  if (result.status >= 300) return "⚠️";
  return "✅";
}

function isHttpBroken(result) {
  return result.status === "TIMEOUT" || result.status === "ERROR" || (result.status >= 400 && result.status !== 403);
}

function isHttpBlocked(result) {
  return result.status === 403;
}

function isHttpRedirect(result) {
  return result.status >= 300 || result.finalUrl !== result.url;
}

function llmStatusIcon(result) {
  if (result.status === "SUPERSEDED" || result.status === "ARCHIVED") return "❌";
  if (result.status === "CURRENT") return "✅";
  if (result.status === "LLM_ERROR") return "🔥";
  return "❓";
}

// ─── Parse a single file into a record ──────────────────────────────────────

function parseFile(filePath) {
  const { data, content: body } = matter.read(filePath);

  const externalUrls = [];

  if (data.websites) {
    for (const website of data.websites) {
      if (website.url) {
        externalUrls.push({
          url: website.url,
          linkText: website["link-text"] || "",
          source: "yaml:websites",
        });
      }
    }
  }

  for (const urlEntry of extractMarkdownUrls(body)) {
    externalUrls.push({
      url: urlEntry.url,
      linkText: urlEntry.linkText,
      source: "markdown",
    });
  }

  const localDataFiles = data["visualisation-data"] ? [data["visualisation-data"]] : [];

  return {
    file: path.relative(CONTENT_ROOT, filePath),
    title: data.title || null,
    externalUrls,
    localDataFiles,
    pageUpdated: data["page-last-updated"] || null,
    body: body.slice(0, 500).replace(/\s+/g, " ").trim(),
  };
}

// ─── Load HTTP results from cached page texts (for --no-http) ────────────

function loadHttpFromPageTexts(allUrls) {
  const httpResults = new Map();
  for (const url of allUrls) {
    const safeFilename = url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
    const cachePath = path.join(LLM_PAGE_TEXTS_DIR, `${safeFilename}.html`);
    if (fs.existsSync(cachePath)) {
      httpResults.set(url, {
        status: 200,
        finalUrl: url,
        body: fs.readFileSync(cachePath, "utf8"),
      });
    }
  }
  return { httpResults };
}

// ─── Step 1: HTTP health check ─────────────────────────────────────────────

async function runHttpChecks(records) {
  console.log("─ Step 1: HTTP health checks ─".padEnd(60, "─"));

  const uniqueUrls = collectUniqueUrls(records);
  const httpResults = new Map();

  // Ensure page-texts directory exists upfront
  if (!fs.existsSync(LLM_PAGE_TEXTS_DIR)) fs.mkdirSync(LLM_PAGE_TEXTS_DIR, { recursive: true });

  for (let batchStart = 0; batchStart < uniqueUrls.length; batchStart += MAX_CONCURRENT_HTTP) {
    const batch = uniqueUrls.slice(batchStart, batchStart + MAX_CONCURRENT_HTTP);

    const batchResults = await Promise.all(
      batch.map(async (url) => {
        const result = await fetchUrl(url);
        // Persist raw HTML so --no-http can replay the HTTP step from disk.
        if (result.body && result.status >= 200 && result.status < 300) {
          const safeFilename = url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
          fs.writeFileSync(path.join(LLM_PAGE_TEXTS_DIR, `${safeFilename}.html`), result.body);
        }
        return { url, ...result };
      })
    );

    for (const result of batchResults) {
      httpResults.set(result.url, result);
      process.stdout.write(
        `\n  [${httpResults.size}/${uniqueUrls.length}] ${httpStatusIcon(result)} ${result.status}  ${result.url.slice(0, 70)}...`
      );
    }

    if (batchStart + MAX_CONCURRENT_HTTP < uniqueUrls.length) {
      await delay(HTTP_RATE_DELAY_MS);
    }
  }
  console.log("\n");

  // Categorise results
  const broken = [];
  const blocked = [];
  const redirected = [];
  const successful = [];

  for (const [url, result] of httpResults) {
    if (isHttpBlocked(result)) {
      blocked.push({ url, ...result });
    } else if (isHttpBroken(result)) {
      broken.push({ url, ...result });
    } else if (isHttpRedirect(result)) {
      redirected.push({ url, ...result });
    } else {
      successful.push({ url, ...result });
    }
  }

  if (blocked.length > 0) {
    console.log("  🚫 BLOCKED (403 - likely bot protection):");
    for (const entry of blocked) {
      console.log(`     ${entry.url}`);
    }
    console.log();
  }

  if (broken.length > 0) {
    console.log("  ❌ BROKEN:");
    for (const entry of broken) {
      console.log(`     ${entry.status}  ${entry.url}`);
    }
    console.log();
  }

  if (redirected.length > 0) {
    console.log("  ⚠️  REDIRECTS:");
    for (const entry of redirected) {
      console.log(`     ${entry.url}`);
      console.log(`        → ${entry.finalUrl}`);
    }
    console.log();
  }

  const summary = {
    total: uniqueUrls.length,
    ok: successful.length,
    redirected: redirected.length,
    blocked: blocked.length,
    broken: broken.length,
  };
  console.log(`  Summary: ${summary.ok} ok, ${summary.redirected} redirected, ${summary.blocked} blocked, ${summary.broken} broken\n`);

  // ── Browser fallback for blocked/failed URLs ──────────────────────────
  const needsBrowser = [...broken, ...blocked];
  let browserFixed = 0;

  if (needsBrowser.length > 0 && playwright) {
    console.log("  🌐 Browser fallback for blocked/failed URLs...");
    await warmupBrowser();

    for (let i = 0; i < needsBrowser.length; i++) {
      const entry = needsBrowser[i];
      process.stdout.write(`\n    [${i + 1}/${needsBrowser.length}] Checking with browser: ${entry.url.slice(0, 60)}...`);

      const browserResult = await fetchUrlWithBrowser(entry.url);

      if (browserResult.status >= 200 && browserResult.status < 400) {
        // Browser succeeded — move from broken/blocked to successful.
        if (browserResult.body) {
          const safeFilename = entry.url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
          fs.writeFileSync(path.join(LLM_PAGE_TEXTS_DIR, `${safeFilename}.html`), browserResult.body);
        }
        httpResults.set(entry.url, browserResult);
        successful.push({ url: entry.url, ...browserResult });
        browserFixed++;

        // Remove from broken or blocked
        const brokenIdx = broken.findIndex(b => b.url === entry.url);
        if (brokenIdx !== -1) broken.splice(brokenIdx, 1);
        const blockedIdx = blocked.findIndex(b => b.url === entry.url);
        if (blockedIdx !== -1) blocked.splice(blockedIdx, 1);

        process.stdout.write(` ✅ ${browserResult.status}`);
      } else {
        process.stdout.write(` ❌ still ${browserResult.status}`);
      }
      await delay(500); // Pause between browser requests
    }
    console.log(`\n  Browser fixed: ${browserFixed}/${needsBrowser.length}\n`);
  } else if (needsBrowser.length > 0 && !playwright) {
    console.log("  ⚠️  Playwright not installed — install with: npm install playwright");
    console.log();
  }

  // Recalculate summary after browser fixes
  const finalSummary = {
    total: uniqueUrls.length,
    ok: successful.length,
    redirected: redirected.length,
    blocked: blocked.length,
    broken: broken.length,
  };

  return { httpResults, broken, blocked, redirected, successful, httpSummary: finalSummary };
}

// ─── Step 2: LLM freshness check ───────────────────────────────────────────

async function runLlmChecks(httpResults, records, { skipLlmCheck, skipCache, noHttp }) {
  if (skipLlmCheck) {
    console.log("─ Step 2: LLM check skipped (--no-llm) ─".padEnd(60, "─"));
    return [];
  }

  // Only check URLs that returned 2xx with a body
  const targets = [];
  for (const [url, result] of httpResults) {
    if (result.status >= 200 && result.status < 300 && result.body) {
      targets.push([url, result]);
    }
  }

  if (targets.length === 0) {
    console.log("─ Step 2: LLM check (nothing to check) ─".padEnd(60, "─"));
    return [];
  }

  // Load cache of previous LLM results (skip if --no-cache)
  const cache = skipCache ? {} : loadLlmCache();
  let cacheHits = 0;
  let newChecks = 0;

  console.log(`─ Step 2: LLM freshness check (${targets.length} URLs) ─`.padEnd(60, "─"));

  const limit = pLimit(MAX_CONCURRENT_LLM);
  let completed = 0;

  const allResults = await Promise.all(
    targets.map(([url, httpResult]) =>
      limit(async () => {
        const matchingRecords = findRecordsForUrl(records, url);

        // Body is always raw HTML at this point:
        //   • normal run: fresh from the HTTP fetch (Step 1)
        //   • --no-http:  loaded from cached .html files
        const pageText = extractPageText(httpResult.body);
        const safeFilename = url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
        fs.writeFileSync(path.join(LLM_PAGE_TEXTS_DIR, `${safeFilename}.txt`), pageText);

        // Check LLM cache second
        if (cache[url]) {
          cacheHits++;
          completed++;
          const result = {
            url,
            files: matchingRecords.map(record => record.file),
            ...cache[url],
            cached: true,
          };
          process.stdout.write(
            `\n  [${completed}/${targets.length}] 📦 ${llmStatusIcon(result)} ${result.status}  ${result.files[0] || result.url.slice(0, 50)}  (cache)`
          );
          return result;
        }

        const llmStartTime = Date.now();
        const llmResult = await askLlm({
          collectionTitle: matchingRecords[0]?.title || "Unknown",
          collectionDescription: matchingRecords[0]?.body || "No description available",
          url,
          pageText,
        });
        const llmElapsedMs = Date.now() - llmStartTime;

        // Cache the result (don't cache errors)
        if (llmResult.status !== "LLM_ERROR") {
          cache[url] = { status: llmResult.status, evidence: llmResult.evidence, newUrl: llmResult.newUrl };
        }
        newChecks++;

        const result = {
          url,
          files: matchingRecords.map(record => record.file),
          ...llmResult,
          cached: false,
        };

        // Save cache and print as each result completes
        saveLlmCache(cache);
        completed++;
        process.stdout.write(
          `\n  [${completed}/${targets.length}] ${llmStatusIcon(result)} ${result.status}  ${result.files[0] || result.url.slice(0, 50)}  (${llmElapsedMs}ms)`
        );

        return result;
      })
    )
  );
  if (cacheHits > 0) process.stdout.write(`  (${cacheHits} from cache)`);
  console.log("\n");

  for (const result of allResults) {
    if (result.status === "SUPERSEDED" || result.status === "ARCHIVED") {
      console.log(`  ❌ ${result.status}  ${result.files.join(", ")}`);
      console.log(`     URL:    ${result.url}`);
      console.log(`     Reason: ${result.evidence}`);
      if (result.newUrl) console.log(`     Latest: ${result.newUrl}`);
      console.log();
    } else if (result.status === "LLM_ERROR") {
      console.log(`  🔥 LLM_ERROR  ${result.files.join(", ")}`);
      console.log(`     URL:    ${result.url}`);
      console.log(`     Error:  ${result.evidence}`);
      console.log();
    }
  }

  const staleCount = allResults.filter(
    result => result.status === "SUPERSEDED" || result.status === "ARCHIVED"
  ).length;
  const errorCount = allResults.filter(
    result => result.status === "LLM_ERROR"
  ).length;
  console.log(`  LLM Summary: ${staleCount} stale, ${errorCount} errors, ${allResults.length - staleCount - errorCount} ok/other\n`);

  return allResults;
}

// ─── Step 3: Local data files ──────────────────────────────────────────────

function runLocalChecks(records) {
  console.log("─ Step 3: Local data files ─".padEnd(60, "─"));

  let okCount = 0;
  let missingCount = 0;

  for (const record of records) {
    for (const dataFilePath of record.localDataFiles) {
      const fullPath = path.join(DATA_ROOT, dataFilePath);
      if (fs.existsSync(fullPath)) {
        okCount++;
      } else {
        missingCount++;
        console.log(`  ❌ MISSING: ${record.file} → visualisation-data: ${dataFilePath}`);
        console.log(`     Expected at: ${fullPath}`);
      }
    }
  }

  if (okCount > 0) {
    console.log(`  ✅ ${okCount} local data files found`);
  }
  if (missingCount === 0 && okCount > 0) {
    console.log(`  ✅ All ${okCount} local data files present`);
  }
  console.log();

  return { ok: okCount, missing: missingCount };
}

// ─── JSON report ────────────────────────────────────────────────────────────

function writeJsonReport(records, state, reportPath) {
  if (!reportPath) return;
  const { allUrls, httpSummary, broken, blocked, redirected, llmResults, localOk, localMissing } = state;

  function buildReferencedBy(url) {
    return findRecordsForUrl(records, url).map(record => ({
      file: record.file,
      title: record.title,
      pageUrl: fileToUrl(record.file),
    }));
  }

  const report = {
    checkedAt: new Date().toISOString(),
    summary: {
      filesScanned: records.length,
      externalUrlsTotal: records.reduce((total, record) => total + record.externalUrls.length, 0),
      uniqueUrlsChecked: allUrls.length,
      httpOk: httpSummary.ok,
      httpRedirected: httpSummary.redirected,
      httpBroken: httpSummary.broken,
      httpBlocked: httpSummary.blocked,
      llmStale: llmResults.filter(result =>
        result.status === "SUPERSEDED" || result.status === "ARCHIVED"
      ).length,
      localDataOk: localOk,
      localDataMissing: localMissing,
    },
    broken: broken.map(entry => ({
      url: entry.url,
      status: entry.status,
      error: entry.error || null,
      referencedBy: buildReferencedBy(entry.url),
    })),
    blocked: (blocked || []).map(entry => ({
      url: entry.url,
      status: entry.status,
      referencedBy: buildReferencedBy(entry.url),
    })),
    redirects: redirected.map(entry => ({
      url: entry.url,
      finalUrl: entry.finalUrl,
      referencedBy: buildReferencedBy(entry.url),
    })),
    llmResults: llmResults.map(result => ({
      url: result.url,
      status: result.status,
      evidence: result.evidence,
      newUrl: result.newUrl,
      files: result.files,
      titles: result.files.map(filePath => {
        const matching = records.find(record => record.file === filePath);
        return {
          file: filePath,
          title: matching?.title || null,
          pageUrl: fileToUrl(filePath),
        };
      }),
    })),
  };

  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log("🔍 data.gov.uk Link Checker\n");

  // Discover files to scan
  let markdownFiles;
  if (flags.file) {
    const fullPath = path.resolve(flags.file);
    if (!fs.existsSync(fullPath)) {
      console.error(`File not found: ${fullPath}`);
      process.exit(1);
    }
    markdownFiles = [fullPath];
    console.log(`Checking single file: ${path.relative(CONTENT_ROOT, fullPath)}\n`);
  } else {
    markdownFiles = [
      ...findFilesInDir(path.join(CONTENT_ROOT, "collections")),
      ...findFilesInDir(path.join(CONTENT_ROOT, "data-manual")),
    ];
    console.log(`Found ${markdownFiles.length} .md content files\n`);
  }

  // Parse all files into records
  const records = markdownFiles.map(parseFile);

  const totalExternal = records.reduce((total, record) => total + record.externalUrls.length, 0);
  const totalLocal = records.reduce((total, record) => total + record.localDataFiles.length, 0);
  console.log(`Extracted ${totalExternal} external URLs, ${totalLocal} local data file references\n`);

  const allUrls = collectUniqueUrls(records);

  // Run checks
  let httpResults, broken, blocked, redirected, httpSummary;
  if (flags["no-http"]) {
    console.log("─ Step 1: HTTP checks skipped (--no-http), loading cached page texts ─".padEnd(60, "─"));
    ({ httpResults } = loadHttpFromPageTexts(allUrls));
    broken = [];
    blocked = [];
    redirected = [];
    httpSummary = { total: allUrls.length, ok: httpResults.size, redirected: 0, blocked: 0, broken: 0 };
    console.log(`  Loaded ${httpResults.size} cached page texts\n`);
  } else {
    ({ httpResults, broken, blocked, redirected, httpSummary } = await runHttpChecks(records));
  }
  const llmResults = await runLlmChecks(httpResults, records, { skipLlmCheck: flags["no-llm"], skipCache: flags["no-cache"], noHttp: flags["no-http"] });
  const { ok: localOk, missing: localMissing } = runLocalChecks(records);

  // Write JSON report
  const state = { allUrls, httpSummary, broken, blocked, redirected, llmResults, localOk, localMissing };
  writeJsonReport(records, state, jsonReportPath);

  if (jsonReportPath) {
    console.log(`📄 JSON report written to ${jsonReportPath}\n`);
  }

  // Clean up browser
  await closeBrowser();

  // Collect LLM errors
  const llmErrors = llmResults.filter(r => r.status === "LLM_ERROR");

  // Final summary
  console.log("═".repeat(60));
  console.log("FINAL SUMMARY");
  console.log("═".repeat(60));
  console.log(`  Files scanned:          ${records.length}`);
  console.log(`  External URLs total:    ${totalExternal}`);
  console.log(`  Unique URLs checked:    ${allUrls.length}`);
  console.log(`  HTTP blocked (403):     ${httpSummary.blocked}`);
  console.log(`  HTTP broken (4xx/5xx):  ${httpSummary.broken}`);
  console.log(`  HTTP redirects (3xx):   ${httpSummary.redirected}`);
  console.log(`  HTTP ok (2xx):          ${httpSummary.ok}`);
  console.log(`  LLM errors:             ${llmErrors.length}`);
  console.log(`  Local data files ok:    ${localOk}`);
  console.log(`  Local data files missing: ${localMissing}`);
  console.log();

  // Exit with error if LLM errors occurred
  if (llmErrors.length > 0) {
    console.error("═".repeat(60));
    console.error("LLM ERRORS DETECTED");
    console.error("═".repeat(60));
    for (const err of llmErrors) {
      console.error(`  URL:           ${err.url}`);
      console.error(`  Referenced in: ${err.files.join(", ")}`);
      console.error(`  Error:         ${err.evidence}`);
      console.error();
    }
    return 1;
  }
  return 0;
}

main().then(exitCode => {
  process.exit(exitCode);
}).catch(async (error) => {
  // Clean up browser if it was started
  await closeBrowser();

  if (error.llmError) {
    console.error("\n🔥 LLM ERROR");
    console.error(`   URL:     ${error.url}`);
    console.error(`   Details: ${error.message}`);
    if (error.evidence && error.evidence !== error.message) {
      console.error(`   Evidence: ${error.evidence}`);
    }
    console.error();
  } else {
    console.error("Fatal error:", error.message || error);
  }
  process.exit(1);
});
