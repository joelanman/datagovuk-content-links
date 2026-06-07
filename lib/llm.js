const fs = require("fs");
const path = require("path");
const JSON5 = require("json5");
const { delay, pLimit, extractPageText } = require("./http");
const { findRecordsForUrl } = require("./content");
const {
  llm: { url: llmUrl, model: llmModel, timeout: llmTimeout, concurrency: llmConcurrency, cacheFile, pageTextsDir },
} = require("./config");

function llmStatusIcon(result) {
  if (result.status === "SUPERSEDED" || result.status === "ARCHIVED") return "❌";
  if (result.status === "CURRENT") return "✅";
  if (result.status === "LLM_ERROR") return "🔥";
  return "❓";
}

function throwLlmError(message, url, evidence) {
  const err = new Error(message);
  err.llmError = true;
  err.url = url;
  err.evidence = evidence;
  throw err;
}

function loadLlmCache() {
  try {
    if (fs.existsSync(cacheFile)) {
      return JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    }
  } catch { /* ignore corrupt cache */ }
  return {};
}

function saveLlmCache(cache) {
  const dir = path.dirname(cacheFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
}

async function askLlm(context, retries = 2) {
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
    const timer = setTimeout(() => controller.abort(), llmTimeout);

    try {
      const response = await fetch(llmUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: llmModel,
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
      if (error.llmError) throw error;

      lastError = error.message;
      if (attempt < retries) {
        const backoffMs = 1000 * (attempt + 1);
        process.stdout.write(` (retry in ${backoffMs / 1000}s...)`);
        await delay(backoffMs);
      }
    }
  }

  throwLlmError(lastError || "unknown", context.url, lastError || "unknown");
}

// ─── Step 2: LLM freshness check orchestrator ──────────────────────────────

async function runLlmChecks(httpResults, records, { skipLlmCheck, skipCache, noHttp }) {
  if (skipLlmCheck) {
    console.log("─ Step 2: LLM check skipped (--no-llm) ─".padEnd(60, "─"));
    return [];
  }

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

  const cache = skipCache ? {} : loadLlmCache();
  let cacheHits = 0;
  let newChecks = 0;

  console.log(`─ Step 2: LLM freshness check (${targets.length} URLs) ─`.padEnd(60, "─"));

  const limit = pLimit(llmConcurrency);
  let completed = 0;

  const allResults = await Promise.all(
    targets.map(([url, httpResult]) =>
      limit(async () => {
        const matchingRecords = findRecordsForUrl(records, url);

        const pageText = extractPageText(httpResult.body);
        const safeFilename = url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100);
        fs.writeFileSync(path.join(pageTextsDir, `${safeFilename}.txt`), pageText);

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

module.exports = { llmStatusIcon, loadLlmCache, saveLlmCache, askLlm, runLlmChecks };
