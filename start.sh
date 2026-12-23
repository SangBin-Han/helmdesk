#!/usr/bin/env bash
# PC를 켠 뒤 실행한다. 이미 켜져 있는 것은 건너뛴다.
exec node "$(dirname "$0")/platform/start.js" "$@"
