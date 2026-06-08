const fs = require("fs");
const path = require("path");
const TurndownService = require("turndown");
const { collectUniqueUrls } = require("./content");
const {
  http: { concurrency: httpConcurrency, rateDelay, timeout: httpTimeout },
  browser: { timeout: browserTimeout },
  llm: { pageTextsDir, maxPageTextLength },
} = require("./config");

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

let playwright = null;
try {
  playwright = require("playwright");
} catch {
  // Playwright not installed — browser fallback disabled
}

// ─── Concurrency helpers ────────────────────────────────────────────────────

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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

// ─── HTTP fetch ─────────────────────────────────────────────────────────────

async function fetchUrl(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), httpTimeout);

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

// ─── Browser fallback for Cloudflare JS challenges ─────────────────────────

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
      timeout: browserTimeout,
    });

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

// ─── Page text extraction ──────────────────────────────────────────────────

function extractPageText(html) {
  const cleaned = html
    .replace(/<(script|style|noscript|iframe|svg|nav)[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*\/>/g, "");
  return turndown
    .turndown(cleaned)
    .replace(/\\([*_\[\]()`#+.~|<>!-])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxPageTextLength);
}

// ─── Status helpers ────────────────────────────────────────────────────────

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
  return result.finalUrl !== result.url;
}

// ─── Load cached HTTP results (for --llm-only mode) ────────────────────────

function readHttpResultsJson(resultsPath) {
  const json = JSON.parse(fs.readFileSync(resultsPath, "utf8"));

  const httpResults = new Map();
  const broken = [];
  const blocked = [];
  const redirected = [];

  for (const entry of json.results) {
    const safeFilename = entry.url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
    const cachePath = path.join(pageTextsDir, `${safeFilename}.html`);
    const body = fs.existsSync(cachePath) ? fs.readFileSync(cachePath, "utf8") : null;

    const result = {
      status: entry.status,
      finalUrl: entry.finalUrl || entry.url,
      body,
      viaBrowser: entry.viaBrowser || false,
      error: entry.error || null,
    };

    httpResults.set(entry.url, result);

    if (entry.status === "TIMEOUT" || entry.status === "ERROR" || (entry.status >= 400 && entry.status !== 403)) {
      broken.push({ url: entry.url, ...result });
    } else if (entry.status === 403) {
      blocked.push({ url: entry.url, ...result });
    } else if (entry.finalUrl && entry.finalUrl !== entry.url) {
      redirected.push({ url: entry.url, ...result });
    }
  }

  return { httpResults, broken, blocked, redirected, httpSummary: json.summary };
}

// ─── Step 1: HTTP health check orchestrator ────────────────────────────────

async function runHttpChecks(pages) {
  console.log("─ Step 1: HTTP health checks ─".padEnd(60, "─"));

  const uniqueUrls = collectUniqueUrls(pages);
  const httpResults = new Map();

  if (!fs.existsSync(pageTextsDir)) fs.mkdirSync(pageTextsDir, { recursive: true });

  for (let batchStart = 0; batchStart < uniqueUrls.length; batchStart += httpConcurrency) {
    const batch = uniqueUrls.slice(batchStart, batchStart + httpConcurrency);

    const batchResults = await Promise.all(
      batch.map(async (url) => {
        const result = await fetchUrl(url);
        if (result.body && result.status >= 200 && result.status < 300) {
          const safeFilename = url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
          fs.writeFileSync(path.join(pageTextsDir, `${safeFilename}.html`), result.body);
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

    if (batchStart + httpConcurrency < uniqueUrls.length) {
      await delay(rateDelay);
    }
  }
  console.log("\n");

  let broken = [];
  let blocked = [];
  let redirected = [];
  let successful = [];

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
    for (const entry of blocked) console.log(`     ${entry.url}`);
    console.log();
  }

  if (broken.length > 0) {
    console.log("  ❌ BROKEN:");
    for (const entry of broken) console.log(`     ${entry.status}  ${entry.url}`);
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
        if (browserResult.body) {
          const safeFilename = entry.url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
          fs.writeFileSync(path.join(pageTextsDir, `${safeFilename}.html`), browserResult.body);
        }
        httpResults.set(entry.url, browserResult);
        successful.push({ url: entry.url, ...browserResult });
        browserFixed++;

        const brokenIdx = broken.findIndex(b => b.url === entry.url);
        if (brokenIdx !== -1) broken.splice(brokenIdx, 1);
        const blockedIdx = blocked.findIndex(b => b.url === entry.url);
        if (blockedIdx !== -1) blocked.splice(blockedIdx, 1);

        process.stdout.write(` ✅ ${browserResult.status}`);
      } else {
        process.stdout.write(` ❌ still ${browserResult.status}`);
      }
      await delay(500);
    }
    console.log(`\n  Browser fixed: ${browserFixed}/${needsBrowser.length}\n`);
  } else if (needsBrowser.length > 0 && !playwright) {
    console.log("  ⚠️  Playwright not installed — install with: npm install playwright");
    console.log();
  }

  const finalSummary = {
    total: uniqueUrls.length,
    ok: successful.length,
    redirected: redirected.length,
    blocked: blocked.length,
    broken: broken.length,
  };

  return { httpResults, broken, blocked, redirected, successful, httpSummary: finalSummary };
}

function writeHttpResultsJson(httpResults, httpSummary, reportPath) {
  const results = [];
  for (const [url, result] of httpResults) {
    results.push({
      url,
      status: result.status,
      finalUrl: result.finalUrl !== url ? result.finalUrl : null,
      error: result.error || null,
      viaBrowser: result.viaBrowser || false,
    });
  }

  const json = {
    checkedAt: new Date().toISOString(),
    summary: httpSummary,
    results,
  };

  fs.writeFileSync(reportPath, JSON.stringify(json, null, 2));
  console.log(`📄 HTTP results written to ${reportPath}`);
}

module.exports = {
  delay,
  pLimit,
  fetchUrl,
  fetchUrlWithBrowser,
  closeBrowser,
  extractPageText,
  httpStatusIcon,
  isHttpBroken,
  isHttpBlocked,
  isHttpRedirect,
  readHttpResultsJson,
  runHttpChecks,
  writeHttpResultsJson,
};
