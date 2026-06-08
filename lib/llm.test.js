const { describe, it, mock, before, after } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { llmStatusIcon, loadResults, saveResults, readLlmResultsJson, askLlm } = require("./llm")

describe("llmStatusIcon", () => {
	it("returns ✅ for CURRENT", () => {
		assert.equal(llmStatusIcon({ status: "CURRENT" }), "✅")
	})

	it("returns ❌ for SUPERSEDED", () => {
		assert.equal(llmStatusIcon({ status: "SUPERSEDED" }), "❌")
	})

	it("returns ❌ for ARCHIVED", () => {
		assert.equal(llmStatusIcon({ status: "ARCHIVED" }), "❌")
	})

	it("returns 🔥 for LLM_ERROR", () => {
		assert.equal(llmStatusIcon({ status: "LLM_ERROR" }), "🔥")
	})

	it("returns ❓ for UNCLEAR", () => {
		assert.equal(llmStatusIcon({ status: "UNCLEAR" }), "❓")
	})

	it("returns ❓ for any unknown status", () => {
		assert.equal(llmStatusIcon({ status: "WHATEVER" }), "❓")
	})
})

describe("loadResults", () => {
	before(() => {
		mock.method(fs, "existsSync", () => false)
		mock.method(fs, "readFileSync", () => JSON.stringify({ results: [] }))
	})

	after(() => {
		mock.reset()
	})

	it("returns empty results when the results file does not exist", () => {
		assert.deepStrictEqual(loadResults(), { results: [] })
	})

	it("returns parsed results when the file exists", () => {
		mock.reset()
		mock.method(fs, "existsSync", () => true)
		mock.method(fs, "readFileSync", () =>
			JSON.stringify({
				checkedAt: "2026-01-01T00:00:00.000Z",
				results: [
					{ url: "https://a.com", status: "CURRENT", evidence: "ok", newUrl: null, files: [] },
				],
			}),
		)

		const data = loadResults()
		assert.equal(data.results.length, 1)
		assert.equal(data.results[0].url, "https://a.com")
		assert.equal(data.results[0].status, "CURRENT")
	})

	it("returns empty results when the file contains corrupt JSON", () => {
		mock.reset()
		mock.method(fs, "existsSync", () => true)
		mock.method(fs, "readFileSync", () => "not json at all {{{")

		const data = loadResults()
		assert.deepStrictEqual(data, { results: [] })
	})
})

describe("saveResults", () => {
	after(() => {
		mock.reset()
	})

	it("creates the directory if needed and writes JSON with checkedAt", () => {
		let madeDir = false
		let writtenPath = null
		let writtenData = null

		mock.method(fs, "existsSync", (p) => {
			if (p === path.dirname(require("./config").llm.resultsFile)) return madeDir
			return false
		})
		mock.method(fs, "mkdirSync", () => {
			madeDir = true
		})
		mock.method(fs, "writeFileSync", (p, data) => {
			writtenPath = p
			writtenData = data
		})

		const results = [
			{ url: "https://b.com", status: "ARCHIVED", evidence: "old", newUrl: null, files: [] },
		]
		saveResults(results)

		assert.equal(madeDir, true)
		assert.ok(writtenPath.includes("llm-check-results.json"))
		const parsed = JSON.parse(writtenData)
		assert.ok(parsed.checkedAt)
		assert.deepStrictEqual(parsed.results, results)
	})

	it("does not create the directory when it already exists", () => {
		mock.reset()
		let mkdirCalled = false

		mock.method(fs, "existsSync", () => true)
		mock.method(fs, "mkdirSync", () => {
			mkdirCalled = true
		})
		mock.method(fs, "writeFileSync", () => {})

		saveResults([])
		assert.equal(mkdirCalled, false)
	})
})

describe("readLlmResultsJson", () => {
	after(() => {
		mock.reset()
	})

	it("reads and returns the results array from the results file", () => {
		const results = [
			{ url: "https://a.com", status: "CURRENT" },
			{ url: "https://b.com", status: "SUPERSEDED" },
		]

		mock.method(fs, "existsSync", () => true)
		mock.method(fs, "readFileSync", () => JSON.stringify({ results }))

		const parsed = readLlmResultsJson()
		assert.deepStrictEqual(parsed, results)
	})

	it("returns an empty array when no results file exists", () => {
		mock.method(fs, "existsSync", () => false)

		const parsed = readLlmResultsJson()
		assert.deepStrictEqual(parsed, [])
	})
})

describe("askLlm", () => {
	after(() => {
		mock.reset()
	})

	function mockFetchResponse(jsonBody) {
		return async () => ({
			ok: true,
			text: async () => JSON.stringify(jsonBody),
		})
	}

	it("parses a successful CURRENT response and returns the result", async () => {
		mock.method(
			globalThis,
			"fetch",
			mockFetchResponse({
				choices: [
					{
						message: {
							content: JSON.stringify({
								status: "CURRENT",
								evidence: "Page is up to date",
								newUrl: null,
							}),
						},
					},
				],
			}),
		)

		const result = await askLlm({
			url: "https://example.com",
			pageText: "Some test page text.",
		})

		assert.deepStrictEqual(result, {
			status: "CURRENT",
			evidence: "Page is up to date",
			newUrl: null,
		})
	})

	it("parses a SUPERSEDED response with a newUrl", async () => {
		mock.method(
			globalThis,
			"fetch",
			mockFetchResponse({
				choices: [
					{
						message: {
							content: JSON.stringify({
								status: "SUPERSEDED",
								evidence: "Has been replaced by newer version",
								newUrl: "https://example.com/v2",
							}),
						},
					},
				],
			}),
		)

		const result = await askLlm({
			url: "https://example.com",
			pageText: "Old page text.",
		})

		assert.equal(result.status, "SUPERSEDED")
		assert.equal(result.evidence, "Has been replaced by newer version")
		assert.equal(result.newUrl, "https://example.com/v2")
	})

	it("defaults to UNCLEAR when result.status is missing", async () => {
		mock.method(
			globalThis,
			"fetch",
			mockFetchResponse({
				choices: [{ message: { content: JSON.stringify({}) } }],
			}),
		)

		const result = await askLlm({ url: "https://example.com", pageText: "text" })
		assert.equal(result.status, "UNCLEAR")
		assert.equal(result.evidence, "")
		assert.equal(result.newUrl, null)
	})

	it("throws an llmError when the API returns a non-ok status after all retries", async () => {
		mock.method(globalThis, "fetch", async () => ({
			ok: false,
			status: 500,
		}))

		await assert.rejects(
			askLlm({ url: "https://example.com", pageText: "text" }, 0),
			(err) => err.llmError && err.url === "https://example.com",
		)
	})

	it("throws an llmError when the API response body cannot be read", async () => {
		mock.method(globalThis, "fetch", async () => ({
			ok: true,
			text: async () => {
				throw new Error("stream error")
			},
		}))

		await assert.rejects(
			askLlm({ url: "https://example.com", pageText: "text" }, 0),
			(err) => err.llmError && err.url === "https://example.com",
		)
	})

	it("throws an llmError when the response is not valid JSON", async () => {
		mock.method(globalThis, "fetch", async () => ({
			ok: true,
			text: async () => "not json at all",
		}))

		await assert.rejects(
			askLlm({ url: "https://example.com", pageText: "text" }, 0),
			(err) => err.llmError && err.evidence.includes("non-JSON"),
		)
	})

	it("throws an llmError when the choices/content path is missing", async () => {
		mock.method(globalThis, "fetch", mockFetchResponse({ choices: [] }))

		await assert.rejects(
			askLlm({ url: "https://example.com", pageText: "text" }, 0),
			(err) => err.llmError && err.evidence.includes("missing choices/content"),
		)
	})

	it("throws an llmError when the LLM content is not valid JSON", async () => {
		mock.method(
			globalThis,
			"fetch",
			mockFetchResponse({
				choices: [{ message: { content: "this is not valid json }" } }],
			}),
		)

		await assert.rejects(
			askLlm({ url: "https://example.com", pageText: "text" }, 0),
			(err) => err.llmError && err.evidence.includes("content not valid JSON"),
		)
	})

	it("throws an llmError when the API returns a json.error field", async () => {
		mock.method(globalThis, "fetch", mockFetchResponse({ error: "model not found" }))

		await assert.rejects(
			askLlm({ url: "https://example.com", pageText: "text" }, 0),
			(err) => err.llmError && err.evidence.includes("model not found"),
		)
	})
})
