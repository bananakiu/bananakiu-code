#!/bin/sh
# Prepare a local merge from two published revisions. The calling checkout may be dirty.
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [ -e "$1" ] || [ -L "$1" ]; then
  echo 'Usage: rehearse-edition-update.sh NEW_DIRECTORY [stable|main|vX.Y.Z]' >&2
  exit 2
fi
destination=$1
target=${2:-stable}
upstream=https://github.com/pingdotgg/t3code.git
case "$target" in
  stable) target=$(gh api repos/pingdotgg/t3code/releases/latest --jq .tag_name) ;;
esac
case "$target" in
  main) ref=refs/heads/main ;;
  v[0-9]*)
    git check-ref-format "refs/tags/$target"
    ref=refs/tags/$target
    ;;
  *) echo 'Choose stable, main, or an upstream version tag.' >&2; exit 2 ;;
esac

git clone --filter=blob:none --single-branch --no-tags --no-checkout \
  --branch edition -- https://github.com/bananakiu/bananakiu-code.git "$destination"
cd -- "$destination"
# Keep vendored reference trees in Git history and outside the build checkout.
git sparse-checkout init --no-cone
git sparse-checkout set --no-cone '/*' '!/.repos/'
git switch --create rehearse-edition origin/edition
git remote add upstream "$upstream"
git fetch --filter=blob:none --no-tags upstream "$ref"
candidate=$(git rev-parse 'FETCH_HEAD^{commit}')
printf 'Edition %s\nUpstream %s %s\n' "$(git rev-parse HEAD)" "$target" "$candidate"
git merge --no-ff --no-commit "$candidate"
