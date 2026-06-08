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

	await runLlmChecks(httpResults, pages, flags["http-only"])

	// Step 4: Reports
	const llmResults = readLlmResultsJson()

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

	// Exit with error code if any LLM errors (details logged in llm.js)
	const llmErrors = llmResults.filter((r) => r.status === "LLM_ERROR")
	return llmErrors.length > 0 ? 1 : 0
}

module.exports = { main }
