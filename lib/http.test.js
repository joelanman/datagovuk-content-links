const { describe, it } = require("node:test")
const assert = require("node:assert/strict")
const { pLimit } = require("./concurrency")
const {
	extractPageText,
	httpStatusIcon,
	isHttpBroken,
	isHttpBlocked,
	isHttpRedirect,
} = require("./http")

describe("pLimit", () => {
	it("runs all tasks and collects results in order", async () => {
		const limit = pLimit(2)
		const results = await Promise.all([
			limit(() => Promise.resolve("a")),
			limit(() => Promise.resolve("b")),
			limit(() => Promise.resolve("c")),
		])
		assert.deepStrictEqual(results, ["a", "b", "c"])
	})

	it("limits concurrency to the given number", async () => {
		const limit = pLimit(1)
		const running = { count: 0, max: 0 }

		function task(id, delayMs) {
			return () =>
				new Promise((resolve) => {
					running.count++
					running.max = Math.max(running.max, running.count)
					setTimeout(() => {
						running.count--
						resolve(id)
					}, delayMs)
				})
		}

		const results = await Promise.all([limit(task(1, 20)), limit(task(2, 20)), limit(task(3, 20))])

		assert.deepStrictEqual(results, [1, 2, 3])
		assert.equal(running.max, 1)
	})

	it("allows multiple tasks to run up to the concurrency limit", async () => {
		const limit = pLimit(2)
		const running = { count: 0, max: 0 }

		function task(id, delayMs) {
			return () =>
				new Promise((resolve) => {
					running.count++
					running.max = Math.max(running.max, running.count)
					setTimeout(() => {
						running.count--
						resolve(id)
					}, delayMs)
				})
		}

		await Promise.all([
			limit(task(1, 30)),
			limit(task(2, 30)),
			limit(task(3, 30)),
			limit(task(4, 30)),
		])

		assert.equal(running.max, 2)
	})

	it("propagates rejections", async () => {
		const limit = pLimit(2)
		const err = new Error("fail")

		await assert.rejects(
			limit(() => Promise.reject(err)),
			(err) => err.message === "fail",
		)
	})

	it("continues processing other tasks after a rejection", async () => {
		const limit = pLimit(2)
		let secondRan = false

		const first = limit(() => Promise.reject(new Error("fail")))
		const second = limit(() => {
			secondRan = true
			return Promise.resolve("ok")
		})

		await assert.rejects(first)
		assert.equal(await second, "ok")
		assert.equal(secondRan, true)
	})
})

describe("extractPageText", () => {
	it("converts simple HTML to markdown", () => {
		const result = extractPageText("<h1>Title</h1><p>Hello world.</p>")
		assert.ok(result.includes("Title"))
		assert.ok(result.includes("Hello world"))
	})

	it("strips script tags and their contents", () => {
		const result = extractPageText("<p>visible</p><script>console.log('hidden')</script>")
		assert.ok(result.includes("visible"))
		assert.equal(result.includes("console.log"), false)
		assert.equal(result.includes("hidden"), false)
	})

	it("strips style tags and their contents", () => {
		const result = extractPageText("<p>text</p><style>body { color: red; }</style>")
		assert.ok(result.includes("text"))
		assert.equal(result.includes("color"), false)
	})

	it("strips noscript, iframe, svg, and nav tag contents", () => {
		const result = extractPageText(
			"<p>keep</p><noscript>nojs</noscript><nav>menu</nav><svg><circle/></svg><iframe src='x'></iframe>",
		)
		assert.ok(result.includes("keep"))
		assert.equal(result.includes("nojs"), false)
		assert.equal(result.includes("menu"), false)
	})

	it("handles empty input", () => {
		const result = extractPageText("")
		assert.equal(result, "")
	})
})

describe("httpStatusIcon", () => {
	it("returns ✅ for 2xx responses", () => {
		assert.equal(httpStatusIcon({ status: 200 }), "✅")
	})

	it("returns ⚠️ for 3xx redirects", () => {
		assert.equal(httpStatusIcon({ status: 301 }), "⚠️")
		assert.equal(httpStatusIcon({ status: 302 }), "⚠️")
	})

	it("returns ❌ for 4xx errors (except 403)", () => {
		assert.equal(httpStatusIcon({ status: 404 }), "❌")
		assert.equal(httpStatusIcon({ status: 410 }), "❌")
	})

	it("returns ❌ for 5xx errors", () => {
		assert.equal(httpStatusIcon({ status: 500 }), "❌")
		assert.equal(httpStatusIcon({ status: 503 }), "❌")
	})

	it("returns 🚫 for 403 (blocked)", () => {
		assert.equal(httpStatusIcon({ status: 403 }), "🚫")
	})

	it("returns ❌ for TIMEOUT", () => {
		assert.equal(httpStatusIcon({ status: "TIMEOUT" }), "❌")
	})

	it("returns ❌ for ERROR", () => {
		assert.equal(httpStatusIcon({ status: "ERROR" }), "❌")
	})
})

describe("isHttpBroken", () => {
	it("returns false for 2xx responses", () => {
		assert.equal(isHttpBroken({ status: 200 }), false)
	})

	it("returns false for 3xx redirects", () => {
		assert.equal(isHttpBroken({ status: 301 }), false)
	})

	it("returns false for 403 (blocked, not broken)", () => {
		assert.equal(isHttpBroken({ status: 403 }), false)
	})

	it("returns true for other 4xx errors", () => {
		assert.equal(isHttpBroken({ status: 404 }), true)
		assert.equal(isHttpBroken({ status: 410 }), true)
	})

	it("returns true for 5xx errors", () => {
		assert.equal(isHttpBroken({ status: 500 }), true)
	})

	it("returns true for TIMEOUT", () => {
		assert.equal(isHttpBroken({ status: "TIMEOUT" }), true)
	})

	it("returns true for ERROR", () => {
		assert.equal(isHttpBroken({ status: "ERROR" }), true)
	})
})

describe("isHttpBlocked", () => {
	it("returns true for 403", () => {
		assert.equal(isHttpBlocked({ status: 403 }), true)
	})

	it("returns false for other statuses", () => {
		assert.equal(isHttpBlocked({ status: 200 }), false)
		assert.equal(isHttpBlocked({ status: 404 }), false)
		assert.equal(isHttpBlocked({ status: 500 }), false)
		assert.equal(isHttpBlocked({ status: "TIMEOUT" }), false)
	})
})

describe("isHttpRedirect", () => {
	it("returns true when finalUrl differs from url", () => {
		assert.equal(isHttpRedirect({ url: "https://a.com", finalUrl: "https://b.com" }), true)
	})

	it("returns false when finalUrl equals url", () => {
		assert.equal(isHttpRedirect({ url: "https://a.com", finalUrl: "https://a.com" }), false)
	})
})
