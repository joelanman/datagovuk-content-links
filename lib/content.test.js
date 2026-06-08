const { describe, it } = require("node:test")
const assert = require("node:assert/strict")
const { fileToUrl, extractMarkdownUrls, uniqueUrls, parseFile } = require("./content")

describe("fileToUrl", () => {
	it("converts a .md path to a data.gov.uk url", () => {
		assert.equal(
			fileToUrl("collections/education/schools.md"),
			"https://www.data.gov.uk/collections/education/schools",
		)
	})

	it("handles deeply nested paths", () => {
		assert.equal(
			fileToUrl("data-manual/some/deep/file.md"),
			"https://www.data.gov.uk/data-manual/some/deep/file",
		)
	})
})

describe("extractMarkdownUrls", () => {
	it("returns an empty array when there are no links", () => {
		assert.deepStrictEqual(extractMarkdownUrls("Just plain text, no links."), [])
	})

	it("extracts a single external http link", () => {
		assert.deepStrictEqual(extractMarkdownUrls("[example](https://example.com)"), [
			{ url: "https://example.com", linkText: "example" },
		])
	})

	it("extracts multiple external links", () => {
		const body = "[first](https://a.com) and [second](https://b.com)"
		assert.deepStrictEqual(extractMarkdownUrls(body), [
			{ url: "https://a.com", linkText: "first" },
			{ url: "https://b.com", linkText: "second" },
		])
	})

	it("skips relative urls", () => {
		assert.deepStrictEqual(extractMarkdownUrls("[local page](/some/page)"), [])
	})

	it("captures image links as regular links", () => {
		assert.deepStrictEqual(extractMarkdownUrls("![an image](https://example.com/photo.png)"), [
			{ url: "https://example.com/photo.png", linkText: "an image" },
		])
	})

	it("skips anchor-only links", () => {
		assert.deepStrictEqual(extractMarkdownUrls("[jump](#section)"), [])
	})
})

describe("uniqueUrls", () => {
	it("returns unique urls across pages", () => {
		const pages = [
			{
				externalUrls: [
					{ url: "https://a.com", linkText: "A" },
					{ url: "https://b.com", linkText: "B" },
				],
			},
			{
				externalUrls: [
					{ url: "https://a.com", linkText: "A again" },
					{ url: "https://c.com", linkText: "C" },
				],
			},
		]
		const result = uniqueUrls(pages)
		assert.deepStrictEqual(result, ["https://a.com", "https://b.com", "https://c.com"])
	})

	it("handles an empty page list", () => {
		assert.deepStrictEqual(uniqueUrls([]), [])
	})

	it("handles pages with no external urls", () => {
		const pages = [{ externalUrls: [] }, { externalUrls: [] }]
		assert.deepStrictEqual(uniqueUrls(pages), [])
	})
})

describe("parseFile", () => {
	it("extracts title, page-last-updated, and website urls from frontmatter", () => {
		const result = parseFile(
			"datagovuk_find/app/content/collections/early-years/child-height-and-weight.md",
		)

		assert.equal(result.file, "collections/early-years/child-height-and-weight.md")
		assert.equal(result.title, "Child height and weight")
		assert.equal(result.pageUpdated, "2026-06-03")
		assert.equal(result.externalUrls.length, 7)
	})

	it("marks frontmatter website urls with source yaml:websites", () => {
		const result = parseFile(
			"datagovuk_find/app/content/collections/early-years/child-height-and-weight.md",
		)

		assert.ok(result.externalUrls.every((u) => u.source === "yaml:websites"))
	})

	it("includes a truncated version of the body", () => {
		const result = parseFile(
			"datagovuk_find/app/content/collections/early-years/child-height-and-weight.md",
		)

		assert.ok(result.body.length > 0)
		assert.ok(result.body.length <= 500)
	})
})
