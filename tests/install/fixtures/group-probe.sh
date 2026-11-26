#!/bin/bash
set -u
# Test fallback for sandboxes that deny process enumeration. This still asks
# the kernel whether the actual group exists; it never invents liveness.
[ "$#" -eq 2 ] && [ "$1" = -g ] || exit 2
exec /usr/bin/perl -MErrno=EPERM,ESRCH -e '
    exit 2 unless $ARGV[0] =~ /^[1-9][0-9]*$/;
    exit 0 if kill(0, -$ARGV[0]) || $! == EPERM;
    exit($! == ESRCH ? 1 : 2);
' "$2"
