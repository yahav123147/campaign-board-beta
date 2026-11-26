#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/tools.sh"

cb_node_main() {
    local cb_version cb_archive
    cb_tools_node_path || return 2
    cb_version=$("$cb_node_dir/bin/node" --version 2>/dev/null) || cb_version=''
    printf '%s\n' "$cb_version"
    if [ "$cb_version" = "v$cb_node_version" ] && [ -x "$cb_node_dir/bin/npm" ]; then
        cb_status=skip; cb_code=NODE_PRESENT; return 0
    fi
    cb_archive="$cb_tools/.downloads/node.tar.gz"
    cb_tools_download "node.assets.$cb_node_platform" "$cb_archive" || return 2
    if ! cb_install_tarball "$cb_archive" "$cb_node_dir" "node-v$cb_node_version-$cb_node_platform"; then
        /bin/rm -f "$cb_archive"; return 2
    fi
    /bin/rm -f "$cb_archive"
    cb_version=$("$cb_node_dir/bin/node" --version) || return 2
    printf '%s\n' "$cb_version"
    [ "$cb_version" = "v$cb_node_version" ] && [ -x "$cb_node_dir/bin/npm" ] || return 2
    cb_status=ok; cb_code=NODE_OK
}
cb_tools_run node cb_node_main DOWNLOAD_FAILED
exit $?
