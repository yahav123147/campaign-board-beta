#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/tools.sh"

cb_python_probe() {
    # python3 is the interpreter path resolved by orchestrator/pythonInterpreter.ts.
    [ -x "$cb_venv/bin/python3" ] && "$cb_venv/bin/python" -c "import PIL, numpy, scipy, bidi, certifi"
}

cb_python_main() {
    local cb_python_version cb_uv_version cb_uv cb_version cb_archive cb_venv cb_home_dir cb_marker cb_expected cb_digest
    cb_tools_platform || { cb_code=PLATFORM_UNSUPPORTED; return 2; }
    if [ "$cb_node_platform" = linux-x64 ]; then
        [ -x /usr/bin/python3.12 ] || { cb_code=PYTHON_MISSING_APT; return 2; }
        cb_python_version=$(/usr/bin/python3.12 -I -c 'import platform; print(platform.python_version())') || return 2
    else
        cb_python_version=$(cb_tools_lock python.version) || return 2
    fi
    cb_home_dir=$(cb_tools_account_home) || return 2
    cb_venv="$cb_home_dir/.campaign-council-venv"
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_VENV+x}" = x ]; then
        cb_tools_path "$CAMPAIGN_BOARD_VENV" || return 2
        cb_venv=$CAMPAIGN_BOARD_VENV
    fi
    cb_digest=$(cb_tools_sha "$cb_board_root/requirements-image-core.lock.txt") || return 2
    cb_expected="$cb_digest $cb_python_version"
    cb_marker="$cb_venv/.campaign-board-lock.sha256"
    if [ -f "$cb_marker" ] && [ "$(/bin/cat "$cb_marker")" = "$cb_expected" ] && cb_python_probe; then
        cb_status=skip; cb_code=PYTHON_PRESENT; return 0
    fi
    /bin/rm -f "$cb_marker" || return 2
    cb_uv_version=$(cb_tools_lock uv.version) || return 2
    cb_uv="$cb_tools/uv-$cb_uv_version/uv"
    cb_version=$("$cb_uv" --version 2>/dev/null) || cb_version=''
    printf '%s\n' "$cb_version"
    case "$cb_version" in
        "uv $cb_uv_version"|"uv $cb_uv_version "*) ;;
        *)
        cb_archive="$cb_tools/.downloads/uv.tar.gz"
        cb_tools_download "uv.assets.$cb_uv_target" "$cb_archive" || return 2
        if ! cb_install_tarball "$cb_archive" "$cb_tools/uv-$cb_uv_version" "uv-$cb_uv_target"; then
            /bin/rm -f "$cb_archive"; cb_code=DOWNLOAD_FAILED; return 2
        fi
        /bin/rm -f "$cb_archive"
        cb_version=$("$cb_uv" --version) || return 2
        printf '%s\n' "$cb_version"
        case "$cb_version" in "uv $cb_uv_version"|"uv $cb_uv_version "*) ;; *) return 2 ;; esac
        # UV_OK is a library milestone, not an extra step protocol line.
        printf '%s\n' UV_OK
        ;;
    esac
    export UV_NO_CONFIG=1 UV_NATIVE_TLS=1 UV_CACHE_DIR="$cb_state/cache/uv"
    if [ "$cb_node_platform" = linux-x64 ]; then
        export UV_PYTHON=/usr/bin/python3.12 UV_PYTHON_DOWNLOADS=never
        "$cb_uv" venv --clear --python /usr/bin/python3.12 "$cb_venv" || return 2
    else
        export UV_PYTHON_INSTALL_DIR="$cb_tools/python" UV_MANAGED_PYTHON=1 UV_PYTHON_DOWNLOADS=automatic
        UV_PYTHON_INSTALL_MIRROR=$(cb_tools_lock python.installMirror) || return 2
        export UV_PYTHON_INSTALL_MIRROR UV_PYTHON_INSTALL_BIN=0
        "$cb_uv" python install --no-bin "$cb_python_version" || return 2
        "$cb_uv" venv --clear --python "$cb_python_version" "$cb_venv" || return 2
    fi
    "$cb_uv" pip install --python "$cb_venv/bin/python" --require-hashes --only-binary :all: -r "$cb_board_root/requirements-image-core.lock.txt" || return 2
    cb_python_probe || return 2
    cb_tools_marker "$cb_marker" "$cb_expected" || return 2
    cb_status=ok; cb_code=PYTHON_OK
}
cb_tools_run python cb_python_main PYTHON_FAILED
exit $?
