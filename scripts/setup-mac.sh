#!/usr/bin/env bash
# Set up agent history on a Mac: update this checkout, build it, export this
# Mac's conversations, index every Mac's, and install the daily sync, the
# Claude Code hook and the skill links. Run it again to update.
#
#   git clone https://github.com/maccman/agent-history.git ~/repos/agent-history
#   ~/repos/agent-history/scripts/setup-mac.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ICLOUD="$HOME/Library/Mobile Documents/com~apple~CloudDocs"

fail() {
  echo "setup: $*" >&2
  exit 1
}

[[ "$(uname)" == "Darwin" ]] || fail "this needs macOS (iCloud Drive)."
[[ -d "$ICLOUD" ]] || fail "iCloud Drive isn't on. Turn it on in System Settings > Apple Account > iCloud."
command -v node >/dev/null || fail "Node 22.15 or later is needed."
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=15)?0:1)' \
  || fail "Node $(node --version) is too old; 22.15 or later is needed (node:sqlite and zstd)."
command -v pnpm >/dev/null || fail "pnpm is needed: npm install -g pnpm"
command -v git >/dev/null || fail "git is needed."
command -v uv >/dev/null || echo "setup: uv not found, so semantic search is off until you run: brew install uv"
command -v pdftotext >/dev/null || echo "setup: pdftotext not found; PDFs are kept but their text isn't indexed (brew install poppler)."

# Update the checkout's branch (or AGENT_HISTORY_BRANCH) unless it has
# local changes.
cd "$REPO"
BRANCH="${AGENT_HISTORY_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
if [[ -z "$(git status --porcelain)" ]]; then
  git fetch --quiet origin "$BRANCH" && git checkout --quiet "$BRANCH" && git merge --ff-only --quiet "origin/$BRANCH" \
    || echo "setup: couldn't update to origin/$BRANCH; building the checkout as it is."
else
  echo "setup: $REPO has local changes; building it as it is."
fi
pnpm install --frozen-lockfile
pnpm build

node --no-warnings dist/cli.js sync
node --no-warnings dist/cli.js install --yes
node --no-warnings dist/cli.js status
