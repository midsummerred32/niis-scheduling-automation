#!/bin/bash
set -e

if [ "${VNC:-0}" = "1" ]; then
  export DISPLAY=:99
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix 2>/dev/null || true
  Xvfb :99 -screen 0 1280x900x24 >/tmp/xvfb.log 2>&1 &
  sleep 0.5
  x11vnc -display :99 -forever -shared -nopw -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
  websockify --web /usr/share/novnc 6080 localhost:5900 >/tmp/novnc.log 2>&1 &
  export HEADLESS=0
else
  export HEADLESS=1
fi

exec node app.js "$@"
