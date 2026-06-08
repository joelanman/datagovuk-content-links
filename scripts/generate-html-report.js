#!/usr/bin/env node

/**
 * Generate an HTML report from a link-check-report.json file using Nunjucks templates.
 *
 * Usage:
 *   node scripts/generate-html-report.js [input.json] [output.html]
 *
 *   Defaults: link-check-report.json → link-check-report.html
 */

const fs = require("fs");
const path = require("path");
const nunjucks = require("nunjucks");

const jsonPath = process.argv[2] || "output/link-check-report.json";
const htmlPath = process.argv[3] || jsonPath.replace(/\.json$/, ".html");

const report = JSON.parse(fs.readFileSync(jsonPath, "utf8"));

// ─── Configure Nunjucks ─────────────────────────────────────────────────────

const templatesDir = path.resolve(__dirname, "..", "templates");
nunjucks.configure(templatesDir);

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Extract collection slug and page slug from a file path. */
function parseFileRef(file) {
  const parts = file.replace(/\.md$/, "").split("/");
  if (parts[0] === "collections" && parts.length >= 3) {
    return { collection: parts[1], page: parts.slice(2).join("/") };
  }
  if (parts[0] === "data-manual" && parts.length >= 2) {
    return { collection: "data-manual", page: parts.slice(1).join("/") };
  }
  return { collection: null, page: file.replace(/\.md$/, "") };
}

/** Humanize a collection slug into a readable title. */
function humanizeCollectionTitle(slug) {
  if (slug === "data-manual") return "Data manual";
  return slug.replace(/-/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

/** Group an array of link entries by collection then page. */
function groupByCollection(entries, type) {
  const collectionMap = new Map();

  for (const entry of entries) {
    let references;
    if (type === "llm" || type === "stale") {
      references = (entry.titles || []).map((titleItem, index) => ({
        file: titleItem.file || entry.files?.[index] || "",
        title: titleItem.title,
        pageUrl: titleItem.pageUrl,
      }));
    } else {
      references = entry.referencedBy || [];
    }

    for (const reference of references) {
      const file = typeof reference === "string" ? reference : reference.file;
      const pageTitle = typeof reference === "string" ? null : reference.title;
      const pageUrl = typeof reference === "string" ? null : reference.pageUrl;

      const { collection, page } = parseFileRef(file);
      const collectionKey = collection || "(other)";
      const collectionDisplayTitle = collection ? humanizeCollectionTitle(collection) : "Other";

      if (!collectionMap.has(collectionKey)) {
        collectionMap.set(collectionKey, { collection: collectionKey, collectionTitle: collectionDisplayTitle, pages: new Map() });
      }
      const collectionGroup = collectionMap.get(collectionKey);

      const pageKey = page || file;
      if (!collectionGroup.pages.has(pageKey)) {
        collectionGroup.pages.set(pageKey, {
          page: pageKey,
          pageTitle: pageTitle || pageKey,
          pageUrl: pageUrl || null,
          items: [],
        });
      }
      collectionGroup.pages.get(pageKey).items.push(entry);
    }
  }

  // Convert Maps to arrays and sort alphabetically
  const result = [];
  const sortedCollectionKeys = [...collectionMap.keys()].sort();
  for (const collectionKey of sortedCollectionKeys) {
    const collectionGroup = collectionMap.get(collectionKey);
    const pagesArray = [];
    const sortedPageKeys = [...collectionGroup.pages.keys()].sort();
    for (const pageKey of sortedPageKeys) {
      pagesArray.push(collectionGroup.pages.get(pageKey));
    }
    result.push({ ...collectionGroup, pages: pagesArray, total: pagesArray.reduce((sum, page) => sum + page.items.length, 0) });
  }
  return result;
}

// ─── Decorate entries with display properties ──────────────────────────────

function badgeParts(status) {
  const llmStatusMap = {
    SUPERSEDED: ["badge-red", "Superseded"],
    ARCHIVED: ["badge-red", "Archived"],
    CURRENT: ["badge-green", "Current"],
    UNCLEAR: ["badge-amber", "Unclear"],
  };
  if (llmStatusMap[status]) return llmStatusMap[status];
  if (status === "ERROR" || status === "TIMEOUT") return ["badge-red", status];
  if (status === "REDIRECT_LOOP") return ["badge-red", "Loop"];
  const numericStatus = Number(status);
  if (isNaN(numericStatus)) return ["badge-red", String(status)];
  if (numericStatus >= 400) return ["badge-red", String(numericStatus)];
  if (numericStatus >= 300) return ["badge-amber", String(numericStatus)];
  return ["badge-green", String(numericStatus)];
}

for (const entry of report.broken || []) {
  [entry.badgeClass, entry.badgeLabel] = badgeParts(entry.status);
}

for (const entry of report.redirects || []) {
  const chain = entry.chain || [];
  entry.isLoop = chain.length >= 2
    && chain[0].to === entry.finalUrl
    && chain.some(step => step.status >= 300);
  entry.chainSteps = chain
    .map(step => `${step.status} → ${step.to.slice(0, 80)}`)
    .join("<br>↳&nbsp;");
  const finalStatus = chain.length > 0
    ? chain[chain.length - 1].status
    : (entry.finalUrl === entry.url ? entry.status : 200);
  [entry.chainFinalClass, entry.chainFinalLabel] = badgeParts(finalStatus);
  const headerStatus = entry.finalUrl === entry.url && entry.chain.length === 0
    ? entry.status
    : 301;
  [entry.badgeClass, entry.badgeLabel] = badgeParts(headerStatus);
}

for (const entry of report.llmResults || []) {
  [entry.badgeClass, entry.badgeLabel] = badgeParts(entry.status);
}

// ─── Build view data ────────────────────────────────────────────────────────

const staleResults = (report.llmResults || []).filter(
  (result) => result.status === "SUPERSEDED" || result.status === "ARCHIVED",
);

const summary = report.summary || {};
const totalIssues = summary.httpBroken + summary.llmStale + (summary.httpRedirected || 0);
const healthPercent = totalIssues === 0 ? 100 : Math.round(((summary.uniqueUrlsChecked - totalIssues) / summary.uniqueUrlsChecked) * 100);

const checkedAt = new Date(report.checkedAt);

const viewData = {
  date: checkedAt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }),
  dateLong: checkedAt.toLocaleDateString("en-GB", {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  }),
  healthPercent,
  summary,
  brokenEntries: report.broken || [],
  brokenCollections: groupByCollection(report.broken || [], "broken"),
  staleEntries: staleResults,
  staleCollections: groupByCollection(staleResults, "stale"),
  redirectEntries: report.redirects || [],
  redirectCollections: groupByCollection(report.redirects || [], "redirect"),
  llmEntries: report.llmResults || [],
  llmCollections: groupByCollection(report.llmResults || [], "llm"),
};

// ─── Render ─────────────────────────────────────────────────────────────────

const html = nunjucks.render("report.njk", viewData);

fs.writeFileSync(htmlPath, html);
console.log(`✅ HTML report written to ${htmlPath}`);
console.log(`   ${summary.httpBroken} broken, ${summary.httpRedirected} redirects, ${summary.llmStale} stale`);
