async function runBrowserFallback({ platform, shopId, jobKey }) {
  let playwright = null;
  try {
    playwright = require("playwright");
  } catch (error) {
    const missing = new Error(
      "Playwright fallback requested but playwright is not installed. Run npm i playwright."
    );
    missing.cause = error;
    throw missing;
  }

  // This is intentionally narrow: browser automation is fallback only.
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    return {
      platform,
      shopId,
      jobKey,
      note: "Browser fallback stub executed. Implement UI selectors only for proven API gaps."
    };
  } finally {
    await browser.close();
  }
}

module.exports = {
  runBrowserFallback
};
