const fs = require("fs");
const path = require("path");
const matter = require("gray-matter");
const { paths: { content: contentRoot } } = require("./config");

function fileToUrl(file) {
  return "https://www.data.gov.uk/" + file.replace(/\.md$/, "");
}

function findFilesInDir(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...findFilesInDir(fullPath));
    } else if (entry.name.endsWith(".md")) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractMarkdownUrls(body) {
  const linkPattern = /\[(?<linkText>[^\]]*)\]\((?<url>[^)]+)\)/g;
  const urls = [];
  for (const { groups } of body.matchAll(linkPattern)) {
    if (/^https?:\/\//i.test(groups.url)) {
      urls.push({ url: groups.url, linkText: groups.linkText });
    }
  }
  return urls;
}

function parseFile(filePath) {
  const { data, content: body } = matter.read(filePath);

  const externalUrls = [];

  if (data.websites) {
    for (const website of data.websites) {
      if (website.url) {
        externalUrls.push({
          url: website.url,
          linkText: website["link-text"] || "",
          source: "yaml:websites",
        });
      }
    }
  }

  for (const urlEntry of extractMarkdownUrls(body)) {
    externalUrls.push({
      url: urlEntry.url,
      linkText: urlEntry.linkText,
      source: "markdown",
    });
  }

  const localDataFiles = data["visualisation-data"] ? [data["visualisation-data"]] : [];

  return {
    file: path.relative(contentRoot, filePath),
    title: data.title || null,
    externalUrls,
    localDataFiles,
    pageUpdated: data["page-last-updated"] || null,
    body: body.slice(0, 500).replace(/\s+/g, " ").trim(),
  };
}

function collectUniqueUrls(records) {
  const urls = [];
  for (const record of records) {
    for (const urlEntry of record.externalUrls) {
      urls.push(urlEntry.url);
    }
  }
  return [...new Set(urls)];
}

function findRecordsForUrl(records, url) {
  return records.filter(record =>
    record.externalUrls.some(urlEntry => urlEntry.url === url)
  );
}

module.exports = { fileToUrl, findFilesInDir, extractMarkdownUrls, parseFile, collectUniqueUrls, findRecordsForUrl };
