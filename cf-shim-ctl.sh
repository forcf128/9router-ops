#!/bin/bash
# cf-shim-ctl.sh — start/stop cf-shim.py via pidfile (avoids pkill -f footguns).
# The shim writes its own pidfile on startup (setsid forks, so $! is unreliable).
PIDFILE="$HOME/.9router-logs/cf-shim.pid"
LOG="$HOME/.9router-logs/cf-shim.log"
case "$1" in
  start)
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      echo "already running pid $(cat "$PIDFILE")"
      exit 0
    fi
    rm -f "$PIDFILE"
    setsid nohup python3 "$HOME/workspace/9router/cf-shim.py" >> "$LOG" 2>&1 < /dev/null &
    for i in $(seq 1 10); do
      sleep 1
      if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
        echo "started pid $(cat "$PIDFILE")"
        exit 0
      fi
    done
    echo "FAILED to start"; tail -5 "$LOG"; exit 1
    ;;
  stop)
    if [ -f "$PIDFILE" ]; then
      kill "$(cat "$PIDFILE")" 2>/dev/null
      sleep 1
      kill -9 "$(cat "$PIDFILE")" 2>/dev/null
      rm -f "$PIDFILE"
    fi
    echo "stopped"
    ;;
  *)
    echo "usage: $0 start|stop"
    ;;
esac
