#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/tools.sh"

# Paths below are the executable layouts of the locked Playwright release.
# Dry-run supplies the active cache directories and revisions for every artifact.
cb_browser_ready() {
    local cb_dry_run cb_locations cb_location cb_executable cb_count=0 cb_arch
    cb_arch=${cb_node_platform#darwin-}
    cb_dry_run=${1-}
    if [ -z "$cb_dry_run" ]; then cb_dry_run=$("$cb_playwright" install --dry-run chromium) || return 2; fi
    printf '%s\n' "$cb_dry_run"
    cb_locations=$(printf '%s\n' "$cb_dry_run" | /usr/bin/sed -n 's/^[[:space:]]*Install location:[[:space:]]*//p')
    [ -n "$cb_locations" ] || return 2
    while IFS= read -r cb_location; do
        cb_tools_path "$cb_location" && [ -d "$cb_location" ] || return 2
        case "${cb_location##*/}" in
            chromium-*) cb_executable="chrome-mac-$cb_arch/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" ;;
            chromium_headless_shell-*) cb_executable="chrome-headless-shell-mac-$cb_arch/chrome-headless-shell" ;;
            ffmpeg-*) cb_executable=ffmpeg-mac ;;
            *) return 2 ;;
        esac
        if [ "$cb_node_platform" = linux-x64 ]; then
            case "${cb_location##*/}" in
                chromium-*) cb_executable=chrome-linux64/chrome ;;
                chromium_headless_shell-*) cb_executable=chrome-headless-shell-linux64/chrome-headless-shell ;;
                ffmpeg-*) cb_executable=ffmpeg-linux ;;
            esac
        fi
        [ -f "$cb_location/$cb_executable" ] && [ -x "$cb_location/$cb_executable" ] || return 2
        cb_count=$((cb_count + 1))
    done <<< "$cb_locations"
    [ "$cb_count" -ge 3 ]
}

cb_browser_main() {
    local cb_playwright cb_version cb_marker cb_name cb_home_dir cb_inventory cb_re='^[0-9]+\.[0-9]+\.[0-9]+$'
    unset PLAYWRIGHT_DOWNLOAD_HOST PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST PLAYWRIGHT_FIREFOX_DOWNLOAD_HOST
    unset PLAYWRIGHT_WEBKIT_DOWNLOAD_HOST PLAYWRIGHT_BROWSERS_PATH PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD
    unset PLAYWRIGHT_HOST_PLATFORM_OVERRIDE
    while IFS= read -r cb_name; do
        case "$cb_name" in npm_package_config_playwright_*) unset "$cb_name" ;; esac
    done < <(compgen -v)
    cb_tools_node_ready || return 2
    CDPATH= cd -- "$cb_board_root" || return 2
    cb_playwright="$cb_board_root/node_modules/.bin/playwright"
    [ -x "$cb_playwright" ] || { cb_code=DEPS_MISSING; return 2; }
    cb_version=$(cb_tools_json 'packages.node_modules/playwright.version' "$cb_board_root/package-lock.json") || return 2
    [[ $cb_version =~ $cb_re ]] || return 2
    # Keep the version marker with deps, so npm ci invalidates it automatically.
    cb_marker="$cb_board_root/node_modules/.campaign-board-browser.sha256"
    # Snapshot before any install, including a failed/interrupted download.
    # Existing entries are retained on retries, so we never claim older caches.
    cb_home_dir=$(cb_tools_account_home) || return 2
    cb_inventory=$("$cb_playwright" install --dry-run chromium) || return 2
    printf '%s\n' "$cb_inventory" | /usr/bin/perl "$cb_board_root/install/lib/ops.pl" browser-record "$cb_state" "$cb_home_dir" || return 2
    if cb_browser_ready "$cb_inventory"; then
        if [ -f "$cb_marker" ] && [ "$(/bin/cat "$cb_marker")" = "$cb_version" ]; then
            cb_status=skip; cb_code=BROWSER_PRESENT; return 0
        fi
    else
        /bin/rm -f "$cb_marker" || return 2
        "$cb_playwright" install chromium || return 2
        # A completion marker can survive removal of an executable. Force a
        # download only if the ordinary install still leaves an incomplete cache.
        if ! cb_browser_ready; then
            "$cb_playwright" install --force chromium || return 2
            cb_browser_ready || return 2
        fi
    fi
    cb_tools_marker "$cb_marker" "$cb_version" || return 2
    cb_status=ok; cb_code=BROWSER_OK
}
cb_tools_run browser cb_browser_main BROWSER_FAILED
exit $?
