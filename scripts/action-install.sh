#!/usr/bin/env bash
set -euo pipefail

action_path="${1:?action path is required}"

# Local development checkouts with a build and installed dependencies use the
# checkout directly; tagged Action runs install the exact published package.
if [[ -f "$action_path/dist/cli.js" && -d "$action_path/node_modules/@atypica" ]]; then
  printf '%s\n' "$action_path/dist/cli.js"
  exit 0
fi

version="$(node -e 'const fs = require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version)' "$action_path/package.json")"
prefix="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/assay-action-${version}"
npm install \
  --prefix "$prefix" \
  --ignore-scripts \
  --no-audit \
  --no-fund \
  --loglevel=error \
  "@atypica/assay@${version}" >&2
printf '%s\n' "$prefix/node_modules/@atypica/assay/dist/cli.js"
