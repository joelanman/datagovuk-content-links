const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const { paths: { content: contentRoot } } = require("./config");
const { findFilesInDir, parseFile, collectUniqueUrls } = require("./content");
const { runHttpChecks, loadHttpFromPageTexts, closeBrowser } = require("./http");
const { runLlmChecks } = require("./llm");
const { writeJsonReport, writeHtmlReport } = require("./report");

// ─── CLI ────────────────────────────────────────────────────────────────────

function parseCli() {
  const { values: flags } = parseArgs({
    options: {
      help:      { type: "boolean" },
      "no-llm":     { type: "boolean" },
      "no-http":    { type: "boolean" },
      "report-only": { type: "boolean" },
      file:         { type: "string" },
      json:         { type: "string", default: "" },
    },
    strict: false,
  });

  if (flags.help) {
    console.log(`
Usage: node index.js [--no-llm] [--no-http] [--no-cache] [--report-only] [--json <path>] [--file <path>]

  --no-llm       Skip LLM checks (HTTP + reports only)
  --no-http      Skip HTTP checks, load cached page texts (LLM + reports only)
  --report-only  Generate HTML from an existing JSON report
  --json <path>  Write a JSON report (default: output/link-check-report.json)
  --file <path>  Check a single .md file only
  --help         Show this help
    `.trim());
    process.exit(0);
  }

  const jsonReportPath =
    flags["report-only"]
      ? (flags.json || "output/link-check-report.json")
      : flags.json !== undefined
        ? (flags.json || "output/link-check-report.json")
        : flags.file
          ? null
          : "output/link-check-report.json";

  return { ...flags, jsonReportPath };
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const flags = parseCli();

  // Report-only mode: generate HTML from existing JSON and exit
  if (flags["report-only"]) {
    const jsonPath = flags.jsonReportPath;
    if (!fs.existsSync(jsonPath)) {
      console.error(`JSON report not found: ${jsonPath}`);
      process.exit(1);
    }
    const htmlPath = jsonPath.replace(/\.json$/, ".html");
    writeHtmlReport(jsonPath, htmlPath);
    return 0;
  }

  console.log("🔍 data.gov.uk Link Checker\n");

  // Discover files
  let markdownFiles;
  if (flags.file) {
    const fullPath = path.resolve(flags.file);
    if (!fs.existsSync(fullPath)) {
      console.error(`File not found: ${fullPath}`);
      process.exit(1);
    }
    markdownFiles = [fullPath];
    console.log(`Checking single file: ${path.relative(contentRoot, fullPath)}\n`);
  } else {
    markdownFiles = [
      ...findFilesInDir(path.join(contentRoot, "collections")),
      ...findFilesInDir(path.join(contentRoot, "data-manual")),
    ];
    console.log(`Found ${markdownFiles.length} .md content files\n`);
  }

  // Parse all files
  const records = markdownFiles.map(parseFile);
  const totalExternal = records.reduce((total, record) => total + record.externalUrls.length, 0);
  console.log(`Extracted ${totalExternal} external URLs\n`);

  const allUrls = collectUniqueUrls(records);

  // Step 1: HTTP checks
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

  // Step 2: LLM checks
  const llmResults = await runLlmChecks(httpResults, records, {
    skipLlmCheck: flags["no-llm"],
    noHttp: flags["no-http"],
  });

  // Step 3: Reports
  const state = { allUrls, httpSummary, broken, blocked, redirected, llmResults };
  writeJsonReport(records, state, flags.jsonReportPath);

  if (flags.jsonReportPath) {
    console.log(`📄 JSON report written to ${flags.jsonReportPath}`);

    const htmlReportPath = flags.jsonReportPath.replace(/\.json$/, ".html");
    writeHtmlReport(flags.jsonReportPath, htmlReportPath);
    console.log();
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
  console.log();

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

module.exports = { main };
