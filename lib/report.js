const fs = require("node:fs")
const path = require("node:path")
const nunjucks = require("nunjucks")
const { fileToUrl, findPagesForUrl } = require("./content")
const { readHttpResults } = require("./http")
const { readLlmResults } = require("./llm")

// ─── JSON report ────────────────────────────────────────────────────────────

function buildJsonReport(pages, urls) {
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

	const brokenEntries = broken.map((entry) => ({
		url: entry.url,
		status: entry.status,
		error: entry.error || null,
		referencedBy: buildReferencedBy(entry.url),
	}))

	const redirectEntries = redirected.map((entry) => ({
		url: entry.url,
		finalUrl: entry.finalUrl,
		status: entry.status,
		referencedBy: buildReferencedBy(entry.url),
	}))

	const llmEntries = llmResults.map((result) => ({
		url: result.url,
		status: result.status,
		evidence: result.evidence,
		newUrl: result.newUrl,
		files: result.files,
		referencedBy: result.files.map((filePath) => {
			const matching = pages.find((page) => page.file === filePath)
			return {
				file: filePath,
				title: matching?.title || null,
				pageUrl: fileToUrl(filePath),
			}
		}),
	}))

	const staleEntries = llmEntries.filter(
		(result) => result.status === "SUPERSEDED" || result.status === "ARCHIVED",
	)

	return {
		checkedAt: new Date().toISOString(),
		summary: {
			filesScanned: pages.length,
			externalUrlsTotal,
			uniqueUrlsChecked: urls.length,
			httpOk: httpSummary.ok,
			httpRedirected: httpSummary.redirected,
			httpBroken: httpSummary.broken,
			httpBlocked: httpSummary.blocked,
			llmStale: staleEntries.length,
		},
		broken: brokenEntries,
		brokenBySection: groupBySection(brokenEntries),
		blocked: (blocked || []).map((entry) => ({
			url: entry.url,
			status: entry.status,
			referencedBy: buildReferencedBy(entry.url),
		})),
		redirects: redirectEntries,
		redirectsBySection: groupBySection(redirectEntries),
		llmResults: llmEntries,
		llmBySection: groupBySection(llmEntries),
		staleBySection: groupBySection(staleEntries),
	}
}

function writeJsonReport(report, reportPath) {
	fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
}

// ─── HTML report ────────────────────────────────────────────────────────────

/** Extract section and page slug from a file path. */
function parseContentPath(file) {
	const withoutExtension = file.replace(/\.md$/, "")
	const parts = withoutExtension.split("/")
	if (parts[0] === "collections" && parts.length >= 3) {
		return { section: parts[1], page: parts.slice(2).join("/") }
	}
	if (parts[0] === "data-manual" && parts.length >= 2) {
		return { section: "data-manual", page: parts.slice(1).join("/") }
	}
	return { section: parts[0], page: parts.slice(1).join("/") }
}

/** Convert a path slug into a readable title. */
function slugToTitle(slug) {
	const words = slug.split("-")
	words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1)
	return words.join(" ")
}

/** Group an array of link entries by section then page. */
function groupBySection(entries) {
	const sectionMap = new Map()

	for (const entry of entries) {
		const references = entry.referencedBy || []

		for (const reference of references) {
			const file = reference.file
			const pageTitle = reference.title
			const pageUrl = reference.pageUrl

			const { section, page } = parseContentPath(file)
			const sectionLabel = slugToTitle(section)

			if (!sectionMap.has(section)) {
				sectionMap.set(section, {
					section,
					sectionTitle: sectionLabel,
					pages: new Map(),
				})
			}
			const sectionGroup = sectionMap.get(section)

			const pageKey = page || file
			if (!sectionGroup.pages.has(pageKey)) {
				sectionGroup.pages.set(pageKey, {
					page: pageKey,
					pageTitle: pageTitle || pageKey,
					pageUrl: pageUrl || null,
					items: [],
				})
			}
			sectionGroup.pages.get(pageKey).items.push(entry)
		}
	}

	const result = []
	for (const sectionKey of [...sectionMap.keys()].sort()) {
		const group = sectionMap.get(sectionKey)
		const sortedPageKeys = [...group.pages.keys()].sort()
		const pages = sortedPageKeys.map((pageKey) => group.pages.get(pageKey))

		let total = 0
		for (const page of pages) {
			total += page.items.length
		}

		result.push({
			section: group.section,
			sectionTitle: group.sectionTitle,
			pages,
			total,
		})
	}

	return result
}

function badgeParts(status) {
	if (status === "SUPERSEDED") return { badgeClass: "badge-red", badgeLabel: "Superseded" }
	if (status === "ARCHIVED") return { badgeClass: "badge-red", badgeLabel: "Archived" }
	if (status === "CURRENT") return { badgeClass: "badge-green", badgeLabel: "Current" }
	if (status === "UNCLEAR") return { badgeClass: "badge-amber", badgeLabel: "Unclear" }

	if (status === "ERROR" || status === "TIMEOUT")
		return { badgeClass: "badge-red", badgeLabel: status }
	if (status === "REDIRECT_LOOP") return { badgeClass: "badge-red", badgeLabel: "Loop" }

	const numericStatus = Number(status)
	if (Number.isNaN(numericStatus)) return { badgeClass: "badge-red", badgeLabel: String(status) }
	if (numericStatus >= 400) return { badgeClass: "badge-red", badgeLabel: String(numericStatus) }
	if (numericStatus >= 300) return { badgeClass: "badge-amber", badgeLabel: String(numericStatus) }
	return { badgeClass: "badge-green", badgeLabel: String(numericStatus) }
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
		Object.assign(entry, badgeParts(entry.status))
	}
	for (const entry of report.redirects || []) {
		const redirectBadge = badgeParts(301)
		entry.badgeClass = redirectBadge.badgeClass
		entry.badgeLabel = redirectBadge.badgeLabel

		const finalBadge = badgeParts(entry.status)
		entry.finalBadgeClass = finalBadge.badgeClass
		entry.finalBadgeLabel = finalBadge.badgeLabel
	}
	for (const entry of report.llmResults || []) {
		Object.assign(entry, badgeParts(entry.status))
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
		brokenBySection: report.brokenBySection || [],
		staleEntries: staleResults,
		staleBySection: report.staleBySection || [],
		redirectEntries: report.redirects || [],
		redirectBySection: report.redirectsBySection || [],
		llmEntries: report.llmResults || [],
		llmBySection: report.llmBySection || [],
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
	writeJsonReport(buildJsonReport(pages, urls), reportPath)
	console.log(`📄 JSON report written to ${reportPath}`)
	writeHtmlReport()
	console.log()
}

module.exports = {
	writeHtmlReport,
	writeReports,
	parseContentPath,
	slugToTitle,
	badgeParts,
	groupBySection,
}
