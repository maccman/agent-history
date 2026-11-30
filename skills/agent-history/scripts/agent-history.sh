#!/usr/bin/env bash
# Runs the agent-history CLI: from PATH if installed, otherwise from the
# checkout this skill lives in (install links the skill from there).
set -euo pipefail

if command -v agent-history >/dev/null 2>&1; then
  exec agent-history "$@"
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="${AGENT_HISTORY_REPO:-$(cd "$HERE/../../.." && pwd)}"
if [[ -f "${REPO}/dist/cli.js" ]]; then
  exec node --no-warnings "${REPO}/dist/cli.js" "$@"
fi

echo "agent-history isn't built in ${REPO}. Run there: pnpm install && pnpm build" >&2
echo "Or query the index directly: sqlite3 \"$HOME/Library/Application Support/agent-history/index.sqlite\"" >&2
exit 1
