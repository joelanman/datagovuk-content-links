const fs = require("node:fs")
const path = require("node:path")
const { parseArgs } = require("node:util")
const config = require("./config")
const { findFilesInDir, parseFile, uniqueUrls } = require("./content")
const { runHttpChecks, readHttpResultsJson, closeBrowser } = require("./http")
const { runLlmChecks, readLlmResultsJson } = require("./llm")
const { writeJsonReport, writeHtmlReport } = require("./report")

// ─── CLI ────────────────────────────────────────────────────────────────────

function parseCli() {
	const flags = parseArgs({
		options: {
			help: { type: "boolean" },
			"http-only": { type: "boolean" },
			"llm-only": { type: "boolean" },
			"report-only": { type: "boolean" },
			file: { type: "string" },
		},
		strict: false,
	}).values

	if (flags.help) {
		console.log(
			`
Usage: node index.js [--http-only] [--llm-only] [--report-only] [--file <path>]

  --http-only    Run HTTP checks + reports (skip LLM)
  --llm-only     Run LLM checks + reports (use cached pages)
  --report-only  Generate HTML from an existing JSON report
  --file <path>  Check a single .md file only
  --help         Show this help
    `.trim(),
		)
		process.exit(0)
	}

	return flags
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
	const flags = parseCli()

	// Report-only mode: generate HTML from existing JSON and exit
	if (flags["report-only"]) {
		writeHtmlReport()
		return 0
	}

	console.log("🔍 data.gov.uk Link Checker\n")

	// Step 1: Parse files
	let markdownFiles
	if (flags.file) {
		const fullPath = path.resolve(flags.file)
		if (!fs.existsSync(fullPath)) {
			console.error(`File not found: ${fullPath}`)
			process.exit(1)
		}
		markdownFiles = [fullPath]
		console.log(`Checking single file: ${path.relative(config.paths.content, fullPath)}\n`)
	} else {
		markdownFiles = [
			...findFilesInDir(path.join(config.paths.content, "collections")),
			...findFilesInDir(path.join(config.paths.content, "data-manual")),
		]
		console.log(`Found ${markdownFiles.length} .md content files\n`)
	}

	const pages = markdownFiles.map(parseFile)
	let totalExternal = 0
	for (const page of pages) totalExternal += page.externalUrls.length
	console.log(`Extracted ${totalExternal} external URLs\n`)

	const urls = uniqueUrls(pages)

	// Step 2: HTTP checks
	if (flags["llm-only"]) {
		console.log("─ Step 2: HTTP checks skipped (--llm-only) ─".padEnd(60, "─"))
	} else {
		await runHttpChecks(pages)
	}

	// Step 3: LLM checks
	const { httpResults, broken, blocked, redirected, httpSummary } = readHttpResultsJson()

	let llmResults
	if (flags["http-only"]) {
		console.log("─ Step 3: LLM checks skipped (--http-only) ─".padEnd(60, "─"))
		llmResults = []
	} else {
		await runLlmChecks(httpResults, pages)
		llmResults = readLlmResultsJson()
	}

	// Step 4: Reports
	if (!flags.file || flags["report-only"]) {
		const jsonReportPath = "output/link-check-report.json"
		const state = {
			urls,
			httpSummary,
			broken,
			blocked,
			redirected,
			llmResults,
		}
		writeJsonReport(pages, state, jsonReportPath)
		console.log(`📄 JSON report written to ${jsonReportPath}`)
		writeHtmlReport()
		console.log()
	}

	// Clean up browser
	await closeBrowser()

	// Collect LLM errors
	const llmErrors = llmResults.filter((r) => r.status === "LLM_ERROR")

	// Final summary
	console.log("═".repeat(60))
	console.log("FINAL SUMMARY")
	console.log("═".repeat(60))
	console.log(`  Files scanned:          ${pages.length}`)
	console.log(`  External URLs total:    ${totalExternal}`)
	console.log(`  Unique URLs checked:    ${urls.length}`)
	console.log(`  HTTP blocked (403):     ${httpSummary.blocked}`)
	console.log(`  HTTP broken (4xx/5xx):  ${httpSummary.broken}`)
	console.log(`  HTTP redirects (3xx):   ${httpSummary.redirected}`)
	console.log(`  HTTP ok (2xx):          ${httpSummary.ok}`)
	console.log(`  LLM errors:             ${llmErrors.length}`)
	console.log()

	if (llmErrors.length > 0) {
		console.error("═".repeat(60))
		console.error("LLM ERRORS DETECTED")
		console.error("═".repeat(60))
		for (const err of llmErrors) {
			console.error(`  URL:           ${err.url}`)
			console.error(`  Referenced in: ${err.files.join(", ")}`)
			console.error(`  Error:         ${err.evidence}`)
			console.error()
		}
		return 1
	}
	return 0
}

module.exports = { main }
