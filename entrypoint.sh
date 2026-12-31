#!/bin/bash
set -e

# Clear Chromium profile singleton files left behind by a previous container.
# The profile lives on a host volume, so an abrupt container stop/recreate leaves
# a lock referencing the old container hostname/PID and Chromium refuses to start.
PROFILE_DIR="${DATA_DIR:-/app/data}/browser"
mkdir -p "$PROFILE_DIR"
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket" \
      "$PROFILE_DIR/Default/SingletonLock" "$PROFILE_DIR/Default/SingletonCookie" "$PROFILE_DIR/Default/SingletonSocket" 2>/dev/null || true

# Live browser view (noVNC) runs by default so the dashboard can show the
# automation's Chromium window and an operator can take over for Google login.
# The VNC/noVNC ports stay internal to the container; niis-web proxies /browser/
# behind dashboard authentication. Set BROWSER_VIEW=0 for a headless-only run.
if [ "${BROWSER_VIEW:-1}" = "1" ]; then
  export DISPLAY=:99
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix 2>/dev/null || true
  # A stopped/started container keeps /tmp, so clear a stale Xvfb lock/socket
  # from the previous run or Xvfb refuses to start on display :99.
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 2>/dev/null || true
  Xvfb :99 -screen 0 1280x900x24 >/tmp/xvfb.log 2>&1 &
  sleep 0.5
  x11vnc -display :99 -forever -shared -nopw -localhost -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
  websockify --web /usr/share/novnc 0.0.0.0:6080 localhost:5900 >/tmp/novnc.log 2>&1 &
  export HEADLESS=0
else
  export HEADLESS=1
fi

exec node app.js "$@"
