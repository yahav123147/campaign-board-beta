#!/bin/bash
set -u
cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 20
source "$cb_board_root/install/mac/finish.sh" || exit 20
cb_configure
cb_rc=$?
case "$cb_rc" in 0|10|20) exit "$cb_rc" ;; *) cb_line configure fail PROTOCOL_ERROR; exit 20 ;; esac
