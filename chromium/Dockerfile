ARG BUILD_FROM=ghcr.io/home-assistant/base:3.24
FROM ${BUILD_FROM}
ARG CHROMIUM_VERSION

ENV LANG=C.UTF-8 \
    DISPLAY=:0 \
    XAUTHORITY=/run/chromeha/Xauthority \
    CHROME_USER_DATA_DIR=/data/chromium

RUN set -eu; \
    for attempt in 1 2 3 4 5; do \
        if apk add --no-cache "chromium${CHROMIUM_VERSION:+=$CHROMIUM_VERSION}" chromium-lang \
            python3 py3-aiohttp novnc xvfb x11vnc fluxbox font-dejavu dbus \
            xauth xrandr xdpyinfo xdotool xclip xprop; then break; fi; \
        [ "$attempt" -lt 5 ] || exit 1; \
        sleep $((attempt * 5)); \
    done; \
    addgroup -S chrome; \
    adduser -S -D -G chrome -h /home/chrome chrome; \
    test -s /usr/share/novnc/core/rfb.js; \
    python3 -c 'import aiohttp'

COPY config.json /opt/chromeha/config.json
COPY gateway.py /opt/chromeha/gateway.py
COPY web/ /opt/chromeha/web/
COPY run.sh /run.sh
RUN chmod 0755 /run.sh && mkdir -p /opt/chromeha && \
    chromium --version > /opt/chromeha/browser-version && \
    grep -E '^Chromium [0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' /opt/chromeha/browser-version

CMD ["/run.sh"]
