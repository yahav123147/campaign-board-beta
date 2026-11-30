#!/bin/bash
set -euo pipefail
# Only the final Hebrew verdict reaches the caller, including unexpected errors.
exec 2>/dev/null
verdict='לא הצלחתי לוודא שהבדיקה של GitHub עברה. לא לפרסם.'
result=1
scratch=''
finish() {
  if [[ -n "$scratch" ]]; then /usr/bin/env -i PATH=/usr/bin:/bin /bin/rm -rf -- "$scratch" || :; fi
  printf '%s\n' "$verdict"
  exit "$result"
}
trap finish EXIT
# Usage: release-verify-download.sh <client checkout> <Y> <X> <ci owner/repo>
[[ $# -eq 4 ]] || exit 1
checkout=$1
revision=$2
approved=$3
ci_repo=$4
[[ "$approved" =~ ^[0-9a-f]{40}$ ]] || exit 1
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || exit 1
[[ "$ci_repo" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ ]] || exit 1
[[ "${ci_repo#*/}" != '.' && "${ci_repo#*/}" != '..' ]] || exit 1
scratch=$(/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/mktemp -d /tmp/board-release-download.XXXXXXXX)
# Do not let inherited Git configuration redirect the repository or run helpers.
for variable in ${!GIT_@}; do unset "$variable"; done
unset DEVELOPER_DIR TOOLCHAINS
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1
export GIT_NO_LAZY_FETCH=1 GIT_GRAFT_FILE=/dev/null
git_object() {
  local hook_args=()
  # Do not mistake our own override for a hook defined by repository config.
  if [[ "$1" != config ]]; then hook_args=(-c hook.reference-transaction.enabled=false); fi
  /usr/bin/git --no-replace-objects -c core.fsmonitor=false -c core.untrackedCache=false \
    ${hook_args[@]+"${hook_args[@]}"} -c log.showSignature=false -c commit.gpgsign=false \
    -c core.hooksPath="$scratch" -c core.attributesFile=/dev/null -C "$checkout" "$@"
}
# Exit 1 means no config matches; other failures must still fail closed.
git_config() {
  git_object config "$@" || [[ $? -eq 1 ]]
}
hooks=$(git_config --name-only --get-regexp '^hook\.') || exit 1
[[ -z "$hooks" ]] || exit 1
partial=$(git_config --name-only --get-regexp '^(extensions\.partialclone|remote\..*\.partialclonefilter)$') || exit 1
[[ -z "$partial" ]] || exit 1
promisors=$(git_config --type=bool --get-regexp '^remote\..*\.promisor$') || exit 1
while IFS= read -r config; do
  [[ "$config" != *' true' ]] || exit 1
done <<< "$promisors"
git_directory=$(git_object rev-parse --path-format=absolute --git-common-dir) || exit 1
grafts="$git_directory/info/grafts"
[[ ! -s "$grafts" && ! -L "$grafts" ]] || exit 1
git_object cat-file commit "$revision" > "$scratch/commit" || exit 1
header_index=0
while IFS= read -r header; do
  [[ -n "$header" ]] || break
  if [[ "$header_index" -eq 0 ]]; then
    [[ "$header" =~ ^tree\ [0-9a-f]{40}$ ]] || exit 1
  elif [[ "$header_index" -eq 1 ]]; then
    [[ "$header" == "parent $approved" ]] || exit 1
  else
    [[ "$header" != 'parent '* ]] || exit 1
  fi
  header_index=$((header_index + 1))
done < "$scratch/commit"
[[ "$header_index" -gt 2 ]] || exit 1
parents=$(git_object rev-list --parents -n 1 "$revision") || exit 1
[[ "$parents" == "$revision $approved" ]] || exit 1
git_object diff-tree -r -t --no-renames --ignore-submodules=none --no-commit-id --raw -z "$approved" "$revision" > "$scratch/diff" || exit 1
# Read NUL-delimited records directly; command substitution would discard NULs.
exec 3< "$scratch/diff"
IFS= read -r -d '' record <&3 || exit 1
IFS= read -r -d '' changed_path <&3 || exit 1
[[ "$record" =~ ^:100644\ 100644\ [0-9a-f]{40}\ [0-9a-f]{40}\ M$ ]] || exit 1
[[ "$changed_path" == INSTALL-WITH-CLAUDE-WINDOWS.md ]] || exit 1
extra=''
if IFS= read -r -d '' extra <&3 || [[ -n "$extra" ]]; then exit 1; fi
exec 3<&-
# Compare root records byte for byte, allowing only the guide blob to differ.
git_object ls-tree --full-tree -z "$approved" > "$scratch/root-x" || exit 1
git_object ls-tree --full-tree -z "$revision" > "$scratch/root-y" || exit 1
exec 3< "$scratch/root-x" 4< "$scratch/root-y"
guides=0
before=''
while IFS= read -r -d '' before <&3; do
  IFS= read -r -d '' after <&4 || exit 1
  if [[ "${before#*$'\t'}" == INSTALL-WITH-CLAUDE-WINDOWS.md ]]; then
    [[ "$before" =~ ^100644\ blob\ [0-9a-f]{40}$'\t'INSTALL-WITH-CLAUDE-WINDOWS\.md$ ]] || exit 1
    [[ "$after" =~ ^100644\ blob\ [0-9a-f]{40}$'\t'INSTALL-WITH-CLAUDE-WINDOWS\.md$ ]] || exit 1
    guides=$((guides + 1))
  else
    [[ "$before" == "$after" ]] || exit 1
  fi
done
[[ -z "$before" && "$guides" -eq 1 ]] || exit 1
extra=''
if IFS= read -r -d '' extra <&4 || [[ -n "$extra" ]]; then exit 1; fi
exec 3<&- 4<&-
git_object show "$revision:INSTALL-WITH-CLAUDE-WINDOWS.md" > "$scratch/guide" || exit 1
/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/osascript -l JavaScript - "$scratch/guide" "$approved" > "$scratch/expected" <<'JXA'
ObjC.import('Foundation');
function run(argv) {
  const text = ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null));
  if (typeof text !== 'string' || text.indexOf('\r') !== -1) throw Error('guide');
  const openings = text.match(/^[ \t]*(?:>[ \t]*)*(?:`{3,}|~{3,})[ \t]*(?:powershell|pwsh|ps1)\b[^\n]*$/gmi);
  if (!openings || openings.length !== 1 || openings[0] !== '```powershell bootstrap') throw Error('block');
  const pattern = /^```powershell bootstrap\n([\s\S]*?)^```[ \t]*$/gm;
  const match = pattern.exec(text);
  if (!match || pattern.exec(text)) throw Error('block');
  const values = ['BoardZipUrl', 'BoardZipSha256', 'BoardCommit'].map(function (key) {
    const lines = match[1].split('\n').filter(function (line) { return new RegExp('^\\s*\\$' + key + '\\s*=').test(line); });
    if (lines.length !== 1) throw Error('header');
    const pin = lines[0].match(new RegExp("^\\$" + key + " = '([^'\\r\\n]+)'$"));
    if (!pin) throw Error('header');
    return pin[1];
  });
  if (!/^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/releases\/download\/win-v[0-9]+\.[0-9]+\.[0-9]+\/board\.zip$/.test(values[0]) || /\/\.\.?(\/|$)/.test(values[0])) throw Error('URL');
  if (!/^[0-9a-f]{64}$/.test(values[1]) || !/^[0-9a-f]{40}$/.test(values[2])) throw Error('pin');
  if (values[2] !== argv[1]) throw Error('snapshot');
  return values[1];
}
JXA
expected=$(/usr/bin/env -i PATH=/usr/bin:/bin /bin/cat "$scratch/expected") || exit 1

downloads="${HOME:?}/Downloads"
if [[ "${CAMPAIGN_BOARD_TEST:-}" == 1 ]]; then
  downloads="${CAMPAIGN_BOARD_RELEASE_DOWNLOADS:-$downloads}"
fi
# Reject Safari's renamed copies and extracted folder, even if board.zip is absent.
shopt -s nullglob
for candidate in "$downloads"/board*; do
  if [[ "$candidate" != "$downloads/board.zip" ]]; then
    verdict='בתיקיית ההורדות יש עוד קובץ או תיקייה בשם board. למחוק אותם, להוריד שוב ולהריץ שוב.'
    exit 1
  fi
done
if [[ -e "$downloads/campaign-council" || -L "$downloads/campaign-council" ]]; then
  verdict='בתיקיית ההורדות יש עוד קובץ או תיקייה בשם board. למחוק אותם, להוריד שוב ולהריץ שוב.'
  exit 1
fi
[[ ! -L "$downloads/board.zip" ]] || exit 1
if [[ ! -e "$downloads/board.zip" ]]; then
  verdict='הקובץ board.zip לא נמצא בתיקיית ההורדות. להוריד אותו שוב מעמוד הטיוטה ב-Safari ולהריץ שוב.'
  exit 1
fi
[[ -f "$downloads/board.zip" ]] || exit 1
api_url="https://api.github.com/repos/$ci_repo/commits/$revision/check-runs?check_name=windows-release-check&filter=all&per_page=100"
if [[ "${CAMPAIGN_BOARD_TEST:-}" == 1 && -n "${CAMPAIGN_BOARD_RELEASE_API_RECORD:-}" ]]; then
  printf '%s\n' "$api_url" > "$CAMPAIGN_BOARD_RELEASE_API_RECORD"
fi
if [[ "${CAMPAIGN_BOARD_TEST:-}" == 1 && -n "${CAMPAIGN_BOARD_RELEASE_API_FILE:-}" ]]; then
  /usr/bin/env -i PATH=/usr/bin:/bin /bin/cat -- "$CAMPAIGN_BOARD_RELEASE_API_FILE" > "$scratch/api.json" || exit 1
else
  # -q must be first: ignore curlrc, including any saved authentication settings.
  /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/curl -q -fsS --proto =https --connect-timeout 15 --max-time 60 \
    -H 'Accept: application/vnd.github+json' \
    "$api_url" \
    -o "$scratch/api.json" || exit 1
fi
/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/osascript -l JavaScript - "$scratch/api.json" "$revision" > /dev/null <<'JXA'
ObjC.import('Foundation');
function run(argv) {
  const data = JSON.parse(ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null)));
  const runs = data.check_runs;
  // Fail closed on incomplete pagination as well as pending, failed or mixed runs.
  if (!Array.isArray(runs) || runs.length === 0 || data.total_count !== runs.length) throw Error('checks');
  if (!runs.every(function (run) {
    return run.name === 'windows-release-check' && run.head_sha === argv[1] && run.status === 'completed' && run.conclusion === 'success' && run.app && run.app.slug === 'github-actions';
  })) throw Error('checks');
  return 'ok';
}
JXA
actual=$(/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/shasum -a 256 -- "$downloads/board.zip") || exit 1
actual=${actual%% *}
if [[ "$actual" != "$expected" ]]; then
  verdict='הקובץ לא זהה. לא לפרסם'
  exit 1
fi
verdict='הקובץ שהורדת זהה בדיוק לקובץ שנבנה מהגרסה ששני הבודקים אישרו. לפרסם? כן / לא'
result=0
