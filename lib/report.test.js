const { describe, it } = require("node:test")
const assert = require("node:assert/strict")
const {
	parseContentPath,
	humanizeCollectionTitle,
	badgeParts,
	groupByCollection,
} = require("./report")

describe("parseContentPath", () => {
	it("extracts collection and page from a collections path", () => {
		const result = parseContentPath("collections/education/schools.md")
		assert.deepStrictEqual(result, {
			section: "education",
			page: "schools",
		})
	})

	it("handles deeply nested page slugs", () => {
		const result = parseContentPath("collections/transport/bus/operators.md")
		assert.deepStrictEqual(result, {
			section: "transport",
			page: "bus/operators",
		})
	})

	it("handles data-manual paths", () => {
		const result = parseContentPath("data-manual/data-types.md")
		assert.deepStrictEqual(result, {
			section: "data-manual",
			page: "data-types",
		})
	})

	it("handles nested data-manual paths", () => {
		const result = parseContentPath("data-manual/guides/publishing.md")
		assert.deepStrictEqual(result, {
			section: "data-manual",
			page: "guides/publishing",
		})
	})

	it("falls back to the first path segment for unrecognised structures", () => {
		const result = parseContentPath("misc/notes.md")
		assert.deepStrictEqual(result, {
			section: "misc",
			page: "notes",
		})
	})

	it("strips .md from the page slug", () => {
		const result = parseContentPath("collections/health/data.md")
		assert.equal(result.page, "data")
	})
})

describe("humanizeCollectionTitle", () => {
	it("returns 'Data manual' for data-manual", () => {
		assert.equal(humanizeCollectionTitle("data-manual"), "Data manual")
	})

	it("converts kebab-case to Title Case", () => {
		assert.equal(humanizeCollectionTitle("early-years"), "Early Years")
	})

	it("handles a single word", () => {
		assert.equal(humanizeCollectionTitle("schools"), "Schools")
	})

	it("capitalises each word", () => {
		assert.equal(humanizeCollectionTitle("local-government"), "Local Government")
	})
})

describe("badgeParts", () => {
	it("returns red for SUPERSEDED", () => {
		assert.deepStrictEqual(badgeParts("SUPERSEDED"), ["badge-red", "Superseded"])
	})

	it("returns red for ARCHIVED", () => {
		assert.deepStrictEqual(badgeParts("ARCHIVED"), ["badge-red", "Archived"])
	})

	it("returns green for CURRENT", () => {
		assert.deepStrictEqual(badgeParts("CURRENT"), ["badge-green", "Current"])
	})

	it("returns amber for UNCLEAR", () => {
		assert.deepStrictEqual(badgeParts("UNCLEAR"), ["badge-amber", "Unclear"])
	})

	it("returns red for ERROR", () => {
		assert.deepStrictEqual(badgeParts("ERROR"), ["badge-red", "ERROR"])
	})

	it("returns red for TIMEOUT", () => {
		assert.deepStrictEqual(badgeParts("TIMEOUT"), ["badge-red", "TIMEOUT"])
	})

	it("returns red with 'Loop' for REDIRECT_LOOP", () => {
		assert.deepStrictEqual(badgeParts("REDIRECT_LOOP"), ["badge-red", "Loop"])
	})

	it("returns green for 2xx numeric status", () => {
		assert.deepStrictEqual(badgeParts(200), ["badge-green", "200"])
	})

	it("returns amber for 3xx numeric status", () => {
		assert.deepStrictEqual(badgeParts(301), ["badge-amber", "301"])
	})

	it("returns red for 4xx numeric status", () => {
		assert.deepStrictEqual(badgeParts(404), ["badge-red", "404"])
	})

	it("returns red for 5xx numeric status", () => {
		assert.deepStrictEqual(badgeParts(500), ["badge-red", "500"])
	})

	it("returns red for any non-numeric, non-special string status", () => {
		assert.deepStrictEqual(badgeParts("UNKNOWN"), ["badge-red", "UNKNOWN"])
	})
})

describe("groupByCollection", () => {
	it("returns an empty array for an empty entry list", () => {
		assert.deepStrictEqual(groupByCollection([], "broken"), [])
	})

	it("groups a single broken entry by collection and page", () => {
		const entries = [
			{
				url: "https://broken.example.com",
				status: 500,
				referencedBy: [{ file: "collections/education/schools.md", title: "Schools" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result.length, 1)
		assert.equal(result[0].collection, "education")
		assert.equal(result[0].collectionTitle, "Education")
		assert.equal(result[0].total, 1)
		assert.equal(result[0].pages.length, 1)
		assert.equal(result[0].pages[0].page, "schools")
		assert.equal(result[0].pages[0].items.length, 1)
	})

	it("groups multiple entries from the same page", () => {
		const entries = [
			{
				url: "https://a.com",
				status: 404,
				referencedBy: [{ file: "collections/education/schools.md", title: "Schools" }],
			},
			{
				url: "https://b.com",
				status: 500,
				referencedBy: [{ file: "collections/education/schools.md", title: "Schools" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result.length, 1)
		assert.equal(result[0].pages.length, 1)
		assert.equal(result[0].pages[0].items.length, 2)
		assert.equal(result[0].total, 2)
	})

	it("groups entries from different pages within the same collection", () => {
		const entries = [
			{
				url: "https://a.com",
				status: 404,
				referencedBy: [{ file: "collections/education/schools.md", title: "Schools" }],
			},
			{
				url: "https://b.com",
				status: 500,
				referencedBy: [{ file: "collections/education/exams.md", title: "Exams" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result.length, 1)
		assert.equal(result[0].total, 2)
		assert.equal(result[0].pages.length, 2)
	})

	it("groups entries from different collections", () => {
		const entries = [
			{
				url: "https://a.com",
				status: 404,
				referencedBy: [{ file: "collections/education/schools.md", title: "Schools" }],
			},
			{
				url: "https://b.com",
				status: 500,
				referencedBy: [{ file: "collections/health/vaccines.md", title: "Vaccines" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result.length, 2)
	})

	it("sorts collections alphabetically", () => {
		const entries = [
			{
				url: "https://z.com",
				status: 404,
				referencedBy: [{ file: "collections/zoo/animals.md" }],
			},
			{
				url: "https://a.com",
				status: 500,
				referencedBy: [{ file: "collections/alpha/first.md" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result[0].collection, "alpha")
		assert.equal(result[1].collection, "zoo")
	})

	it("sorts pages alphabetically within a collection", () => {
		const entries = [
			{
				url: "https://z.com",
				status: 404,
				referencedBy: [{ file: "collections/education/zoology.md" }],
			},
			{
				url: "https://a.com",
				status: 500,
				referencedBy: [{ file: "collections/education/art.md" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result[0].pages[0].page, "art")
		assert.equal(result[0].pages[1].page, "zoology")
	})

	it("handles entries with no referencedBy", () => {
		const entries = [{ url: "https://orphan.com", status: 404 }]

		const result = groupByCollection(entries, "broken")
		assert.equal(result.length, 0)
	})

	it("handles data-manual collection", () => {
		const entries = [
			{
				url: "https://broken.example.com",
				status: 500,
				referencedBy: [{ file: "data-manual/guides/setup.md", title: "Setup" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result[0].collection, "data-manual")
		assert.equal(result[0].collectionTitle, "Data manual")
	})

	it("handles unknown paths by using the first segment as section", () => {
		const entries = [
			{
				url: "https://broken.example.com",
				status: 500,
				referencedBy: [{ file: "misc/notes.md", title: "Notes" }],
			},
		]

		const result = groupByCollection(entries, "broken")
		assert.equal(result[0].collection, "misc")
		assert.equal(result[0].collectionTitle, "Misc")
	})

	it("groups llm entries using the titles array", () => {
		const entries = [
			{
				url: "https://stale.example.com",
				status: "SUPERSEDED",
				evidence: "replaced",
				newUrl: null,
				files: ["collections/education/schools.md"],
				titles: [
					{
						file: "collections/education/schools.md",
						title: "Schools",
						pageUrl: "https://www.data.gov.uk/collections/education/schools",
					},
				],
			},
		]

		const result = groupByCollection(entries, "llm")
		assert.equal(result.length, 1)
		assert.equal(result[0].pages[0].pageTitle, "Schools")
		assert.equal(
			result[0].pages[0].pageUrl,
			"https://www.data.gov.uk/collections/education/schools",
		)
	})

	it("uses 'stale' type the same as 'llm' for grouping", () => {
		const entries = [
			{
				url: "https://stale.example.com",
				status: "ARCHIVED",
				files: ["collections/health/data.md"],
				titles: [{ file: "collections/health/data.md", title: "Data", pageUrl: null }],
			},
		]

		const result = groupByCollection(entries, "stale")
		assert.equal(result.length, 1)
		assert.equal(result[0].collection, "health")
	})

	it("handles llm entry with empty titles array", () => {
		const entries = [
			{
				url: "https://orphan.example.com",
				status: "CURRENT",
				files: [],
				titles: [],
			},
		]

		const result = groupByCollection(entries, "llm")
		assert.equal(result.length, 0)
	})

	it("falls back to the files array index when title lacks a file", () => {
		const entries = [
			{
				url: "https://stale.example.com",
				status: "SUPERSEDED",
				files: ["collections/education/schools.md"],
				titles: [{ title: "Schools" }],
			},
		]

		const result = groupByCollection(entries, "llm")
		assert.equal(result.length, 1)
		assert.equal(result[0].pages[0].page, "schools")
	})
})
