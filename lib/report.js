const fs = require("fs");
const path = require("path");
const { paths: { data: dataRoot } } = require("./config");
const { fileToUrl, findRecordsForUrl } = require("./content");

// ─── Step 3: Local data files ──────────────────────────────────────────────

function runLocalChecks(records) {
  console.log("─ Step 3: Local data files ─".padEnd(60, "─"));

  let okCount = 0;
  let missingCount = 0;

  for (const record of records) {
    for (const dataFilePath of record.localDataFiles) {
      const fullPath = path.join(dataRoot, dataFilePath);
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
      status: entry.status,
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

module.exports = { runLocalChecks, writeJsonReport };
