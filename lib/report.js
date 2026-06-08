const fs = require("node:fs")
const path = require("node:path")
const nunjucks = require("nunjucks")
const { fileToUrl, findPagesForUrl } = require("./content")
const { readHttpResults } = require("./http")
const { readLlmResults } = require("./llm")

// ─── JSON report ────────────────────────────────────────────────────────────

function writeJsonReport(pages, urls, reportPath) {
	if (!reportPath) return
	const { httpSummary, broken, blocked, redirected } = readHttpResults()
	const llmResults = readLlmResults()

	function buildReferencedBy(url) {
		return findPagesForUrl(pages, url).map((page) => ({
			file: page.file,
			title: page.title,
			pageUrl: fileToUrl(page.file),
		}))
	}

	let externalUrlsTotal = 0
	for (const page of pages) externalUrlsTotal += page.externalUrls.length

	const report = {
		checkedAt: new Date().toISOString(),
		summary: {
			filesScanned: pages.length,
			externalUrlsTotal,
			uniqueUrlsChecked: urls.length,
			httpOk: httpSummary.ok,
			httpRedirected: httpSummary.redirected,
			httpBroken: httpSummary.broken,
			httpBlocked: httpSummary.blocked,
			llmStale: llmResults.filter(
				(result) => result.status === "SUPERSEDED" || result.status === "ARCHIVED",
			).length,
		},
		broken: broken.map((entry) => ({
			url: entry.url,
			status: entry.status,
			error: entry.error || null,
			referencedBy: buildReferencedBy(entry.url),
		})),
		blocked: (blocked || []).map((entry) => ({
			url: entry.url,
			status: entry.status,
			referencedBy: buildReferencedBy(entry.url),
		})),
		redirects: redirected.map((entry) => ({
			url: entry.url,
			finalUrl: entry.finalUrl,
			status: entry.status,
			referencedBy: buildReferencedBy(entry.url),
		})),
		llmResults: llmResults.map((result) => ({
			url: result.url,
			status: result.status,
			evidence: result.evidence,
			newUrl: result.newUrl,
			files: result.files,
			titles: result.files.map((filePath) => {
				const matching = pages.find((page) => page.file === filePath)
				return {
					file: filePath,
					title: matching?.title || null,
					pageUrl: fileToUrl(filePath),
				}
			}),
		})),
	}

	fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
}

// ─── HTML report ────────────────────────────────────────────────────────────

/** Extract collection slug and page slug from a file path. */
function parseFileRef(file) {
	const parts = file.replace(/\.md$/, "").split("/")
	if (parts[0] === "collections" && parts.length >= 3) {
		return { collection: parts[1], page: parts.slice(2).join("/") }
	}
	if (parts[0] === "data-manual" && parts.length >= 2) {
		return { collection: "data-manual", page: parts.slice(1).join("/") }
	}
	return { collection: null, page: file.replace(/\.md$/, "") }
}

/** Humanize a collection slug into a readable title. */
function humanizeCollectionTitle(slug) {
	if (slug === "data-manual") return "Data manual"
	return slug.replace(/-/g, " ").replace(/\b\w/g, (char) => char.toUpperCase())
}

/** Group an array of link entries by collection then page. */
function groupByCollection(entries, type) {
	const collectionMap = new Map()

	for (const entry of entries) {
		let references
		if (type === "llm" || type === "stale") {
			references = (entry.titles || []).map((titleItem, index) => ({
				file: titleItem.file || entry.files?.[index] || "",
				title: titleItem.title,
				pageUrl: titleItem.pageUrl,
			}))
		} else {
			references = entry.referencedBy || []
		}

		for (const reference of references) {
			const file = typeof reference === "string" ? reference : reference.file
			const pageTitle = typeof reference === "string" ? null : reference.title
			const pageUrl = typeof reference === "string" ? null : reference.pageUrl

			const { collection, page } = parseFileRef(file)
			const collectionKey = collection || "(other)"
			const collectionDisplayTitle = collection ? humanizeCollectionTitle(collection) : "Other"

			if (!collectionMap.has(collectionKey)) {
				collectionMap.set(collectionKey, {
					collection: collectionKey,
					collectionTitle: collectionDisplayTitle,
					pages: new Map(),
				})
			}
			const collectionGroup = collectionMap.get(collectionKey)

			const pageKey = page || file
			if (!collectionGroup.pages.has(pageKey)) {
				collectionGroup.pages.set(pageKey, {
					page: pageKey,
					pageTitle: pageTitle || pageKey,
					pageUrl: pageUrl || null,
					items: [],
				})
			}
			collectionGroup.pages.get(pageKey).items.push(entry)
		}
	}

	// Convert Maps to arrays and sort alphabetically
	const result = []
	const sortedCollectionKeys = [...collectionMap.keys()].sort()
	for (const collectionKey of sortedCollectionKeys) {
		const collectionGroup = collectionMap.get(collectionKey)
		const pagesArray = []
		const sortedPageKeys = [...collectionGroup.pages.keys()].sort()
		for (const pageKey of sortedPageKeys) {
			pagesArray.push(collectionGroup.pages.get(pageKey))
		}
		let pageTotal = 0
		for (const page of pagesArray) pageTotal += page.items.length
		result.push({ ...collectionGroup, pages: pagesArray, total: pageTotal })
	}
	return result
}

function badgeParts(status) {
	const llmStatusMap = {
		SUPERSEDED: ["badge-red", "Superseded"],
		ARCHIVED: ["badge-red", "Archived"],
		CURRENT: ["badge-green", "Current"],
		UNCLEAR: ["badge-amber", "Unclear"],
	}
	if (llmStatusMap[status]) return llmStatusMap[status]
	if (status === "ERROR" || status === "TIMEOUT") return ["badge-red", status]
	if (status === "REDIRECT_LOOP") return ["badge-red", "Loop"]
	const numericStatus = Number(status)
	if (Number.isNaN(numericStatus)) return ["badge-red", String(status)]
	if (numericStatus >= 400) return ["badge-red", String(numericStatus)]
	if (numericStatus >= 300) return ["badge-amber", String(numericStatus)]
	return ["badge-green", String(numericStatus)]
}

function writeHtmlReport() {
	const jsonPath = "output/link-check-report.json"
	if (!fs.existsSync(jsonPath)) {
		console.error(`JSON report not found: ${jsonPath}`)
		process.exit(1)
	}
	const htmlPath = jsonPath.replace(/\.json$/, ".html")

	const report = JSON.parse(fs.readFileSync(jsonPath, "utf8"))

	const templatesDir = path.resolve(__dirname, "..", "templates")
	nunjucks.configure(templatesDir)

	// Decorate entries with display properties
	for (const entry of report.broken || []) {
		;[entry.badgeClass, entry.badgeLabel] = badgeParts(entry.status)
	}
	for (const entry of report.redirects || []) {
		;[entry.badgeClass, entry.badgeLabel] = badgeParts(301)
		;[entry.finalBadgeClass, entry.finalBadgeLabel] = badgeParts(entry.status)
	}
	for (const entry of report.llmResults || []) {
		;[entry.badgeClass, entry.badgeLabel] = badgeParts(entry.status)
	}

	const staleResults = (report.llmResults || []).filter(
		(result) => result.status === "SUPERSEDED" || result.status === "ARCHIVED",
	)

	const summary = report.summary || {}
	const totalIssues = summary.httpBroken + summary.llmStale + (summary.httpRedirected || 0)
	const healthPercent =
		totalIssues === 0
			? 100
			: Math.round(((summary.uniqueUrlsChecked - totalIssues) / summary.uniqueUrlsChecked) * 100)

	const checkedAt = new Date(report.checkedAt)

	const viewData = {
		date: checkedAt.toLocaleDateString("en-GB", {
			day: "numeric",
			month: "short",
			year: "numeric",
		}),
		dateLong: checkedAt.toLocaleDateString("en-GB", {
			weekday: "long",
			day: "numeric",
			month: "long",
			year: "numeric",
			hour: "2-digit",
			minute: "2-digit",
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
	}

	const html = nunjucks.render("report.njk", viewData)
	fs.writeFileSync(htmlPath, html)
	console.log(`✅ HTML report written to ${htmlPath}`)
	console.log(
		`   ${summary.httpBroken} broken, ${summary.httpRedirected} redirects, ${summary.llmStale} stale`,
	)
}

function writeReports(pages, urls) {
	const reportPath = "output/link-check-report.json"
	writeJsonReport(pages, urls, reportPath)
	console.log(`📄 JSON report written to ${reportPath}`)
	writeHtmlReport()
	console.log()
}

module.exports = {
	writeHtmlReport,
	writeReports,
	parseFileRef,
	humanizeCollectionTitle,
	badgeParts,
	groupByCollection,
}
