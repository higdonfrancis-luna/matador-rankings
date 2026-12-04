#!/usr/bin/env bash
# Runs every check in this folder against ../index.html in a headless browser (needs Playwright).
# Each check prints one line per assertion; any FAIL line makes this script exit with an error.
cd "$(dirname "$0")" || exit 1
failed=0
for f in *.js; do
  echo "== $f"
  node "$f" || failed=1
done
[ "$failed" = 0 ] && echo "All checks passed." || echo "Some checks failed."
exit "$failed"
