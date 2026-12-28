# Playwright's browser downloads, Firefox's and WebKit's, from its CDN and
# the mirror it falls back to. Playwright itself comes from npm, `@npm`.
#
# Chromium is downloaded from storage.googleapis.com instead, which this list
# leaves out: anyone can put a file there, so a project that needs Chromium
# lists it itself.
[
  "cdn.playwright.dev"
  "playwright.download.prss.microsoft.com"
]
