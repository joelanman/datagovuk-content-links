const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const { paths: { content: contentRoot } } = require("./config");
const { findFilesInDir, parseFile, collectUniqueUrls } = require("./content");
const { runHttpChecks, readHttpResultsJson, writeHttpResultsJson, closeBrowser } = require("./http");
const { runLlmChecks } = require("./llm");
const { writeJsonReport, writeHtmlReport } = require("./report");

// ─── CLI ────────────────────────────────────────────────────────────────────

function parseCli() {
  const { values: flags } = parseArgs({
    options: {
      help:      { type: "boolean" },
      "http-only":  { type: "boolean" },
      "llm-only":   { type: "boolean" },
      "report-only": { type: "boolean" },
      file:         { type: "string" },
    },
    strict: false,
  });

  if (flags.help) {
    console.log(`
Usage: node index.js [--http-only] [--llm-only] [--report-only] [--file <path>]

  --http-only    Run HTTP checks + reports (skip LLM)
  --llm-only     Run LLM checks + reports (use cached pages)
  --report-only  Generate HTML from an existing JSON report
  --file <path>  Check a single .md file only
  --help         Show this help
    `.trim());
    process.exit(0);
  }

  const jsonReportPath = flags["report-only"] || !flags.file
    ? "output/link-check-report.json"
    : null;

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
  const pages = markdownFiles.map(parseFile);
  let totalExternal = 0;
  for (const page of pages) totalExternal += page.externalUrls.length;
  console.log(`Extracted ${totalExternal} external URLs\n`);

  const allUrls = collectUniqueUrls(pages);

  // Step 1: HTTP checks
  let httpResults, broken, blocked, redirected, httpSummary;
  if (flags["llm-only"]) {
    console.log("─ Step 1: HTTP checks skipped (--llm-only), loading from JSON ─".padEnd(60, "─"));
    const resultsPath = "output/http-check-results.json";
    if (!fs.existsSync(resultsPath)) {
      console.error(`HTTP results not found: ${resultsPath}`);
      console.error("Run 'npm run http' first.");
      process.exit(1);
    }
    ({ httpResults, broken, blocked, redirected, httpSummary } = readHttpResultsJson(resultsPath));
    console.log(`  Loaded ${httpResults.size} URLs from ${resultsPath}\n`);
  } else {
    ({ httpResults, broken, blocked, redirected, httpSummary } = await runHttpChecks(pages));
    writeHttpResultsJson(httpResults, httpSummary, "output/http-check-results.json");
  }

  // Step 2: LLM checks
  const llmResults = await runLlmChecks(httpResults, pages, {
    httpOnly: flags["http-only"],
    llmOnly: flags["llm-only"],
  });

  // Step 3: Reports
  const state = { allUrls, httpSummary, broken, blocked, redirected, llmResults };
  writeJsonReport(pages, state, flags.jsonReportPath);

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
  console.log(`  Files scanned:          ${pages.length}`);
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
