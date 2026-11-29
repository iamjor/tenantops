#!/usr/bin/env bash
# Build a clean-history release candidate from one committed source tree (see docs/release-candidate.md).
# Usage: scripts/release/build-candidate.sh <source-commit> <new-directory>
# The candidate gets one root commit on main, no remote, and no refs or history from this repository.
# Nothing is pushed. Run from a clean checkout; the export uses `git archive`, never the working tree.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <source-commit> <new-directory>" >&2
  exit 2
fi
source_ref=$1
out=$2
repo="$(git rev-parse --show-toplevel)"
source_commit="$(git -C "$repo" rev-parse --verify "${source_ref}^{commit}")"
if [ -e "$out" ]; then
  echo "refusing: $out already exists" >&2
  exit 1
fi
author_name="$(git -C "$repo" config user.name)"
author_email="$(git -C "$repo" config user.email)"
source_date="$(git -C "$repo" show -s --format=%cI "$source_commit")"

mkdir -p "$out"
git -C "$repo" archive --format=tar "$source_commit" | tar -x -C "$out"

# Candidate-only adaptation: remove blocks marked as private from Markdown files. Markers are HTML
# comments, so the original files render unchanged; unbalanced markers stop the build.
node - "$out" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[2];
const start = "<!-- private:start -->";
const end = "<!-- private:end -->";
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith(".md") ? [p] : [];
  });
for (const file of walk(root)) {
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(start) && !text.includes(end)) continue;
  const opens = text.split(start).length - 1;
  const closes = text.split(end).length - 1;
  if (opens !== closes) throw new Error(`unbalanced private markers in ${path.relative(root, file)}`);
  const stripped = text
    .replace(/<!-- private:start -->[\s\S]*?<!-- private:end -->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n+$/, "\n");
  if (stripped.includes(start) || stripped.includes(end)) {
    throw new Error(`nested private markers in ${path.relative(root, file)}`);
  }
  fs.writeFileSync(file, stripped);
  console.log(`adapted: ${path.relative(root, file)} (${opens} private block(s) removed)`);
}
NODE

cd "$out"
git init -q -b main
git config user.name "$author_name"
git config user.email "$author_email"
git config commit.gpgsign false
git add -A
GIT_AUTHOR_DATE="$source_date" GIT_COMMITTER_DATE="$source_date" \
  git commit -q -m "TenantOps 0.1.0 release candidate"

echo "source_commit=$source_commit"
echo "candidate_commit=$(git rev-parse HEAD)"
echo "candidate_tree=$(git rev-parse 'HEAD^{tree}')"
echo "files=$(git ls-files | wc -l)"
echo "manifest_sha256=$(git ls-tree -r HEAD | sha256sum | cut -d' ' -f1)"
echo "remotes=$(git remote | wc -l)"
