#!/usr/bin/env bash
# Paired test for scripts/release-notes.sh. Builds a throwaway git repository
# under mktemp -d, runs the script inside it, and asserts the propositions the
# release checklist rests on: the two tag namespaces, the previous-tag rule for
# a stable tag and for a prerelease, the pre-tag preview, and the failures.
#
# Usage: bash scripts/release-notes.test.sh
set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-notes.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

CASES=0
PASSED=0

ok() {
    CASES=$((CASES + 1))
    PASSED=$((PASSED + 1))
    printf 'ok %s %s\n' "$CASES" "$1"
}

no() {
    CASES=$((CASES + 1))
    printf 'not ok %s %s\n    %s\n' "$CASES" "$1" "$2"
}

# The script under test runs as a separate process through its own shebang and
# executable bit, the way the checklist invokes it, so its errexit is not
# suppressed by this capture; RUN_RC carries the status explicitly.
RUN_OUT=""
RUN_RC=0
run() {
    RUN_RC=0
    RUN_OUT="$(scripts/release-notes.sh "$@" 2>&1)" || RUN_RC=$?
}

commit() {
    printf '%s\n' "$1" >>history.txt
    git add -A
    git commit -q -m "$1"
}

commit_lines() {
    printf '%s\n' "$RUN_OUT" |
        awk '/^## Commits$/ { inside = 1; next } inside && /^- / { n++ } END { print n + 0 }'
}

last_line() {
    printf '%s\n' "$RUN_OUT" | tail -n 1
}

contributors() {
    printf '%s\n' "$RUN_OUT" |
        awk '/^## Contributors$/ { inside = 1; next } inside && /^## / { exit } inside && /^- / { print }'
}

# --- fake gh -----------------------------------------------------------------

# The script reads the contributors from GitHub's generate-notes endpoint. CI
# has no gh login, so a fake gh on PATH prints the body in $WORK/gh-body,
# records each argument of the generate-notes call on its own line in
# $WORK/gh-args, and exits with the status in $WORK/gh-rc. A repo view call
# prints the canonical name in $WORK/gh-repo. No case reaches the network.
mkdir -p "$WORK/bin"
printf 'example/repo\n' >"$WORK/gh-repo"
cat >"$WORK/bin/gh" <<EOF
#!/usr/bin/env bash
if [ "\$1" = repo ]; then cat "$WORK/gh-repo"; exit 0; fi
printf '%s\n' "\$@" >"$WORK/gh-args"
rc="\$(cat "$WORK/gh-rc" 2>/dev/null || echo 0)"
[ "\$rc" -eq 0 ] || { echo 'gh: HTTP 401: Bad credentials' >&2; exit "\$rc"; }
cat "$WORK/gh-body"
EOF
chmod +x "$WORK/bin/gh"
PATH="$WORK/bin:$PATH"
printf '**Full Changelog**: https://github.com/example/repo/compare/a...b\n' >"$WORK/gh-body"

gh_body() {
    printf '%s\n' "$@" >"$WORK/gh-body"
}

# --- fixture -----------------------------------------------------------------

mkdir -p "$WORK/repo/scripts"
cp "$SCRIPT" "$WORK/repo/scripts/release-notes.sh"
chmod +x "$WORK/repo/scripts/release-notes.sh"
cd "$WORK/repo"

git -c init.defaultBranch=main init -q .
git config user.name "release-notes test"
git config user.email "release-notes-test@example.com"
git config commit.gpgsign false
git remote add origin https://github.com/example/repo.git

cat >CHANGELOG.md <<'EOF'
# Changelog

## [1.0.0] - 2026-01-01

The first stable release.
EOF
commit "feat: the first cut"
git tag v1.7.0

commit "fix: correct the coder"
git tag 1.0.0

cat >CHANGELOG.md <<'EOF'
# Changelog

## [1.1.0] - unreleased

The builder consumers asked for.

### Features

- A builder consumers can call without hand-rolling the payload. (#7)

## [1.0.0] - 2026-01-01

The first stable release.
EOF
commit "feat: add the builder (#7)"
git tag 1.1.0-rc1

# A temp-file rewrite rather than sed -i, whose in-place flag differs between
# GNU and BSD sed.
sed 's/^## \[1\.1\.0\] - unreleased$/## [1.1.0] - 2026-02-01/' CHANGELOG.md >CHANGELOG.md.new
mv CHANGELOG.md.new CHANGELOG.md
commit "chore(release): 1.1.0"
git tag 1.1.0

commit "chore: a version the changelog does not document"
git tag 1.1.1

cat >CHANGELOG.md <<'EOF'
# Changelog

## [1.2.0]

The entry the preview reads before the tag exists.

### Bug fixes

- The coder keeps the trailing byte. (#9)

## [1.1.0] - 2026-02-01

The builder consumers asked for.

### Features

- A builder consumers can call without hand-rolling the payload. (#7)

## [1.0.0] - 2026-01-01

The first stable release.
EOF
commit "docs: open the 1.2.0 entry"

git checkout -q -b release/1.7 v1.7.0
cat >CHANGELOG.md <<'EOF'
# Changelog

## [1.7.1] - 2026-01-05

The maintenance line takes the same fix.

### Bug fixes

- The coder keeps the trailing byte on the maintenance line. (#8)

## [1.0.0] - 2026-01-01

The first stable release.
EOF
commit "fix: keep the trailing byte (#8)"
git tag v1.7.1
git checkout -q main

# --- 1: a stable tag skips the prerelease between it and the last stable one --

run 1.1.0
want="$(git rev-list --count 1.0.0..1.1.0)"
got="$(commit_lines)"
if [ "$RUN_RC" -eq 0 ] &&
    [ "$(printf '%s\n' "$RUN_OUT" | head -n 1)" = "The builder consumers asked for." ] &&
    printf '%s\n' "$RUN_OUT" | grep -qx '## Features' &&
    ! printf '%s\n' "$RUN_OUT" | grep -qx '### Features' &&
    ! printf '%s\n' "$RUN_OUT" | grep -q '^## \[1\.1\.0\]' &&
    [ "$got" = "$want" ] &&
    [ "$(last_line)" = "Full changelog: https://github.com/example/repo/compare/1.0.0...1.1.0" ]; then
    ok "1.1.0 drops the entry heading, promotes the sections, lists $want commits since 1.0.0, and ends with the link"
else
    no "1.1.0 body" "rc=$RUN_RC commits=$got want=$want last='$(last_line)'"
fi

# --- 2: a prerelease reads the base-version entry and takes the nearest tag ---

run 1.1.0-rc1
want="$(git rev-list --count 1.0.0..1.1.0-rc1)"
got="$(commit_lines)"
if [ "$RUN_RC" -eq 0 ] &&
    printf '%s\n' "$RUN_OUT" | grep -qx '## Features' &&
    [ "$got" = "$want" ] &&
    [ "$(last_line)" = "Full changelog: https://github.com/example/repo/compare/1.0.0...1.1.0-rc1" ]; then
    ok "1.1.0-rc1 reads the [1.1.0] entry as it stands at the rc and lists the $want commit since 1.0.0"
else
    no "1.1.0-rc1 body" "rc=$RUN_RC commits=$got want=$want last='$(last_line)'"
fi

# --- 3: the v namespace resolves among v tags --------------------------------

run v1.7.1
want="$(git rev-list --count v1.7.0..v1.7.1)"
got="$(commit_lines)"
if [ "$RUN_RC" -eq 0 ] &&
    printf '%s\n' "$RUN_OUT" | grep -qx '## Bug fixes' &&
    [ "$got" = "$want" ] &&
    [ "$(last_line)" = "Full changelog: https://github.com/example/repo/compare/v1.7.0...v1.7.1" ]; then
    ok "v1.7.1 resolves the v namespace and links v1.7.0...v1.7.1"
else
    no "v1.7.1 body" "rc=$RUN_RC commits=$got want=$want last='$(last_line)'"
fi

# --- 4: the failures ---------------------------------------------------------

run 9.9.9
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q '9\.9\.9'; then
    ok "an unknown tag exits non-zero and names the tag"
else
    no "unknown tag" "rc=$RUN_RC out='$RUN_OUT'"
fi

run 1.1.1
if [ "$RUN_RC" -ne 0 ] &&
    printf '%s\n' "$RUN_OUT" | grep -q 'CHANGELOG' &&
    printf '%s\n' "$RUN_OUT" | grep -q '1\.1\.1'; then
    ok "a version with no CHANGELOG entry at its tag exits non-zero and names the version"
else
    no "missing CHANGELOG entry" "rc=$RUN_RC out='$RUN_OUT'"
fi

run 1.0.0
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'by hand'; then
    ok "the first tag in its namespace exits non-zero and sends the body to be written by hand"
else
    no "first tag in namespace" "rc=$RUN_RC out='$RUN_OUT'"
fi

run
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'no tag given'; then
    ok "no argument exits non-zero and names the missing tag"
else
    no "no argument" "rc=$RUN_RC out='$RUN_OUT'"
fi

# --- 5: a bare tag ignores a reachable v tag ---------------------------------

run 1.1.0
if [ "$RUN_RC" -eq 0 ] &&
    [ "$(last_line)" = "Full changelog: https://github.com/example/repo/compare/1.0.0...1.1.0" ] &&
    ! printf '%s\n' "$RUN_OUT" | grep -q 'v1\.7\.0'; then
    ok "1.1.0 ignores the reachable v1.7.0 and resolves PREV in the bare namespace"
else
    no "bare namespace isolation" "rc=$RUN_RC last='$(last_line)'"
fi

# --- 6: the pre-tag preview --------------------------------------------------

run 1.2.0 main
want="$(git rev-list --count 1.1.1..main)"
got="$(commit_lines)"
if [ "$RUN_RC" -eq 0 ] &&
    printf '%s\n' "$RUN_OUT" | grep -qx '## Bug fixes' &&
    [ "$got" = "$want" ] &&
    [ "$(last_line)" = "Full changelog: https://github.com/example/repo/compare/1.1.1...1.2.0" ]; then
    ok "1.2.0 main previews the body from the CHANGELOG at main and the $want commit since 1.1.1"
else
    no "preview from main" "rc=$RUN_RC commits=$got want=$want last='$(last_line)'"
fi

run 1.2.0
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q '1\.2\.0'; then
    ok "1.2.0 without a ref exits non-zero and names the absent tag"
else
    no "absent tag without a ref" "rc=$RUN_RC out='$RUN_OUT'"
fi

# --- 7: a preview from a ref that already carries the tag is refused --------

git tag 1.2.0
run 1.2.0 main
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'already tags'; then
    ok "1.2.0 main is refused once main carries the 1.2.0 tag"
else
    no "preview from a tagged ref" "rc=$RUN_RC out='$RUN_OUT'"
fi

# --- 8: a stable tag whose only earlier tags are prereleases takes the nearest -

git checkout -q --orphan candidates
{
    printf '%s\n' '# Changelog' '' '## [3.0.0]' '' 'A line that started with candidates.' '' '### Features' ''
    printf '%s\n' '- The first stable release of the line. (#20)'
} >CHANGELOG.md
commit "feat: start the 3.0 line"
git tag 3.0.0-rc1
commit "fix: the candidate fix (#20)"
git tag 3.0.0
run 3.0.0
if [ "$RUN_RC" -eq 0 ] &&
    [ "$(last_line)" = "Full changelog: https://github.com/example/repo/compare/3.0.0-rc1...3.0.0" ] &&
    [ "$(commit_lines)" = "1" ]; then
    ok "3.0.0 with only 3.0.0-rc1 before it falls back to the candidate and lists 1 commit"
else
    no "stable after only prereleases" "rc=$RUN_RC last='$(last_line)' commits=$(commit_lines)"
fi
git checkout -q main

# --- 9: the contributors section ---------------------------------------------

U=https://github.com/example/repo/pull
gh_body "## What's Changed" \
    "* fix: one by @zed in $U/12" \
    "* feat: two by @Alice in $U/9" \
    "* fix: three by @zed in $U/3" \
    "* chore(deps): bump by @dependabot[bot] in $U/11" \
    "* docs: four by @bob in $U/10" \
    "" \
    "## New Contributors" \
    "* @bob made their first contribution in $U/10" \
    "" \
    "**Full Changelog**: https://github.com/example/repo/compare/1.0.0...1.1.0"
run 1.1.0
want="$(printf '%s\n' '- @Alice: #9' '- @bob: #10 (first contribution)' '- @dependabot[bot]: #11' '- @zed: #3, #12')"
section_order="$(printf '%s\n' "$RUN_OUT" | grep -n '^## \(Features\|Contributors\|Commits\)$' | cut -d: -f2 | tr '\n' ' ')"
if [ "$RUN_RC" -eq 0 ] && [ "$(contributors)" = "$want" ] &&
    [ "$section_order" = "## Features ## Contributors ## Commits " ]; then
    ok "1.1.0 lists each author once, sorted without case, PRs ascending, bot kept, first contribution marked, before Commits"
else
    no "contributors section" "rc=$RUN_RC order='$section_order' got='$(contributors)'"
fi
want_args="$(printf '%s\n' api repos/example/repo/releases/generate-notes \
    -f tag_name=1.1.0 -f previous_tag_name=1.0.0 --jq .body)"
if [ "$(cat "$WORK/gh-args")" = "$want_args" ]; then
    ok "tag mode asks generate-notes for 1.0.0..1.1.0 with --jq .body and without target_commitish"
else
    no "tag mode gh arguments" "args='$(cat "$WORK/gh-args")'"
fi

# A title can hold " by @" and " in https://", a line can repeat, a URL can
# name another repository, and a New Contributors line can have no PR line.
# GitHub writes the canonical name, which here differs from origin by case.
printf 'Example/Repo\n' >"$WORK/gh-repo"
U2=https://github.com/Example/Repo/pull
gh_body "## What's Changed" \
    "* fix: revert by @mallory in https://github.com/example/repo/pull/1 by @aB in $U2/5" \
    "* feat: two by @aB in $U2/5" \
    "* feat: five by @a_b in $U2/6" \
    "* feat: six by @Zed in $U2/8" \
    "* feat: seven by @zed in $U2/7" \
    "* feat: elsewhere by @eve in https://github.com/other/repo/pull/4" \
    "* feat: longer by @eve in https://github.com/example/repo-fork/pull/4" \
    "" \
    "## New Contributors" \
    "* @aB made their first contribution in $U2/5" \
    "* @ghost made their first contribution in $U2/99" \
    "" \
    "**Full Changelog**: https://github.com/Example/Repo/compare/1.0.0...1.1.0"
run 1.1.0
printf 'example/repo\n' >"$WORK/gh-repo"
want="$(printf '%s\n' '- @a_b: #6' '- @aB: #5 (first contribution)' '- @Zed: #8' '- @zed: #7')"
if [ "$RUN_RC" -eq 0 ] && [ "$(contributors)" = "$want" ]; then
    ok "titles with by and in, a repeated line, other repositories, and a stray new contributor give one line each, lowercase order"
else
    no "contributors edge cases" "rc=$RUN_RC got='$(contributors)'"
fi

gh_body "## What's Changed" \
    "* feat: elsewhere by @eve in https://github.com/other/repo/pull/4" \
    "" \
    "**Full Changelog**: https://github.com/example/repo/compare/1.0.0...1.1.0"
run 1.1.0
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'example/repo'; then
    ok "pull request lines with no URL of this repository exit non-zero"
else
    no "only other repository" "rc=$RUN_RC out='$RUN_OUT'"
fi

gh_body "**Full Changelog**: https://github.com/example/repo/compare/1.0.0...1.1.0"
run 1.1.0
if [ "$RUN_RC" -eq 0 ] && ! printf '%s\n' "$RUN_OUT" | grep -q '^## Contributors$' &&
    printf '%s\n' "$RUN_OUT" | grep -qx '## Commits'; then
    ok "a range with no merged pull request has no Contributors section"
else
    no "range with no PR" "rc=$RUN_RC out='$RUN_OUT'"
fi

gh_body "## What's Changed" "* an entry with no author or link"
run 1.1.0
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'generate-notes'; then
    ok "a malformed generate-notes response exits non-zero and names the endpoint"
else
    no "malformed response" "rc=$RUN_RC out='$RUN_OUT'"
fi

gh_body "* fix: one by @zed in $U/12"
echo 1 >"$WORK/gh-rc"
run 1.1.0
rm -f "$WORK/gh-rc"
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'gh api' &&
    printf '%s\n' "$RUN_OUT" | grep -q 'Bad credentials'; then
    ok "a failed gh call exits non-zero and passes on the gh error"
else
    no "failed gh call" "rc=$RUN_RC out='$RUN_OUT'"
fi

# A PATH with the tools the script needs and no gh.
mkdir -p "$WORK/nogh"
for tool in bash env git awk sed sort cat; do
    ln -sf "$(command -v "$tool")" "$WORK/nogh/$tool"
done
RUN_RC=0
RUN_OUT="$(PATH="$WORK/nogh" scripts/release-notes.sh 1.1.0 2>&1)" || RUN_RC=$?
if [ "$RUN_RC" -ne 0 ] && printf '%s\n' "$RUN_OUT" | grep -q 'needs gh'; then
    ok "a missing gh exits non-zero and names gh"
else
    no "gh missing" "rc=$RUN_RC out='$RUN_OUT'"
fi

git tag -d 1.2.0 >/dev/null
gh_body "* fix: keep the byte by @carol in $U/9"
run 1.2.0 main
sha="$(git rev-parse main)"
if [ "$RUN_RC" -eq 0 ] && [ "$(contributors)" = "- @carol: #9" ] &&
    [ "$(cat "$WORK/gh-args")" = "$(printf '%s\n' api repos/example/repo/releases/generate-notes \
        -f tag_name=1.2.0 -f previous_tag_name=1.1.1 -f "target_commitish=$sha" --jq .body)" ]; then
    ok "the preview passes target_commitish=<sha of main> and prints the section"
else
    no "preview contributors" "rc=$RUN_RC args='$(cat "$WORK/gh-args")' got='$(contributors)'"
fi

printf 'passed %s/%s\n' "$PASSED" "$CASES"
[ "$PASSED" -eq "$CASES" ]
