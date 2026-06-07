const path = require("path");

module.exports = {
  paths: {
    content: path.resolve(__dirname, "..", "datagovuk_find", "app", "content"),
    data: path.resolve(__dirname, "..", "datagovuk_find", "app", "content", "data"),
  },
  http: {
    concurrency: 8,
    rateDelay: 200,
    timeout: 10_000,
  },
  browser: {
    timeout: 15_000,
  },
  llm: {
    url: "http://localhost:2234/v1/chat/completions",
    model: "lmstudio-community/Qwen3.5-4B-Q4_K_M-nothink",
    timeout: 60_000,
    concurrency: 1,
    cacheFile: path.resolve(__dirname, "..", "tmp", "llm-cache.json"),
    pageTextsDir: path.resolve(__dirname, "..", "tmp", "llm-page-texts"),
    maxPageTextLength: 4000,
  },
};
