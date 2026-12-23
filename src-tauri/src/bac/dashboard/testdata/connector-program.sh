#!/bin/sh
set -eu
cd "$(dirname "$0")"
test -z "${PYTHONHOME-}${PYTHONPATH-}"
case "$0" in
  */batc) test "$1" = managed-runtime; shift ;;
esac
case "$1" in
  describe) test "$#" = 1 ;;
  browser|status|resume|stop) test "$#" = 3 && test "$2" = --data-dir && test "$3" = "$PWD/central" || exit 3 ;;
  *) exit 4 ;;
esac
echo "$1" >> calls
echo sensitive-output-canary >&2
cat "$1.out"
if test -f delay; then exec 1>&-; exec sleep 4; fi
exit "$(cat "$1.code")"
