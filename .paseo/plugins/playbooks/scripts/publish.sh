#!/usr/bin/env bash
set -euo pipefail

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$BRANCH" == "main" || "$BRANCH" == "master" || "$BRANCH" == "HEAD" ]]; then
  echo "Refusing to publish from protected or detached branch: $BRANCH" >&2
  exit 1
fi

# Commit only if there are staged, unstaged, or untracked changes
git add -A
if ! git diff --cached --quiet; then
  COMMIT_MSG="${PLAYBOOK_TASK_TITLE:-Workshop task on $BRANCH}"
  git commit -m "$COMMIT_MSG"
fi

# Ensure the branch actually has commits ahead of origin/main before pushing
if [[ "$(git rev-list --count origin/main..HEAD)" -eq 0 ]]; then
  echo "No commits ahead of origin/main to publish." >&2
  exit 1
fi

git push -u origin "$BRANCH"

# Open a draft PR automatically if gh CLI is available (skip if one already exists)
if command -v gh >/dev/null 2>&1; then
  if ! gh pr view "$BRANCH" >/dev/null 2>&1; then
    gh pr create --draft --fill --base "${PLAYBOOK_PUBLISH_BASE:-workshop/lens-sim-m1}" --head "$BRANCH"
  fi
fi
