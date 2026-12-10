#!/bin/sh
export DSH_DEBUG_DIR=/root/hb-debug
exec node /root/dist/run.js "$@"
