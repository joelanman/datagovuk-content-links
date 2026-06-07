#!/usr/bin/env node
const { main } = require("../lib");

main().then(exitCode => {
  process.exit(exitCode);
}).catch(async (error) => {
  // Clean up browser if it was started
  const { closeBrowser } = require("../lib/http");
  await closeBrowser();

  if (error.llmError) {
    console.error("\n🔥 LLM ERROR");
    console.error(`   URL:     ${error.url}`);
    console.error(`   Details: ${error.message}`);
    if (error.evidence && error.evidence !== error.message) {
      console.error(`   Evidence: ${error.evidence}`);
    }
    console.error();
  } else {
    console.error("Fatal error:", error.message || error);
  }
  process.exit(1);
});
