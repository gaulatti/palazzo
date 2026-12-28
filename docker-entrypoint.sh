#!/bin/sh
# docker-entrypoint.sh
#
# First-stage entrypoint for the Palazzo container.
# 1. Generates an Icecast2 XML configuration from environment variables.
# 2. Starts Icecast2 in the background.
# 3. Execs the Node.js API server (passed via CMD).
set -e

# Defaults for Icecast configuration.
ICECAST_PORT="${ICECAST_PORT:-8000}"
PASS="${ICECAST_SOURCE_PASSWORD:-palazzo-source}"
# The mount Liquidsoap publishes to (stream.service.ts reads the same ICECAST_MOUNT); the fallback mount covers it.
ICECAST_MOUNT="${ICECAST_MOUNT:-/stream}"

# Where Icecast runs (gaulatti/palazzo#91). By default it runs in this container, next to the engine. In production it
# runs in its own long-lived container (PALAZZO_ROLE=icecast, same image) and the engine container reaches it at
# ICECAST_HOST, so replacing the engine does not close a listener's connection: Icecast moves them to /fallback and
# back when the new engine connects.
ICECAST_HOST="${ICECAST_HOST:-127.0.0.1}"
PALAZZO_ROLE="${PALAZZO_ROLE:-all}"

# Engine only: Icecast is another container. The HLS directory is a volume both mount.
if [ "$PALAZZO_ROLE" != icecast ] && [ "$ICECAST_HOST" != 127.0.0.1 ] && [ "$ICECAST_HOST" != localhost ]; then
    mkdir -p /usr/share/icecast2/web/hls
    echo "Icecast is at ${ICECAST_HOST}:${ICECAST_PORT}; not started here"
    exec "$@"
fi

# Write Icecast config — all authentication uses the same password
# and CORS is wide-open so browser-based clients can connect.
cat > /etc/icecast2/icecast.xml << EOF
<icecast>
    <location>Earth</location>
    <admin>admin@localhost</admin>
    <hostname>localhost</hostname>
    <limits>
        <clients>150</clients>
        <sources>3</sources>
        <queue-size>2097152</queue-size>
        <client-timeout>30</client-timeout>
        <header-timeout>15</header-timeout>
        <source-timeout>10</source-timeout>
        <burst-on-connect>1</burst-on-connect>
        <burst-size>262144</burst-size>
    </limits>
    <authentication>
        <source-password>${PASS}</source-password>
        <relay-password>${PASS}</relay-password>
        <admin-user>admin</admin-user>
        <admin-password>${PASS}</admin-password>
    </authentication>
    <listen-socket>
        <port>${ICECAST_PORT}</port>
    </listen-socket>
    <http-headers>
        <header name="Access-Control-Allow-Origin" value="*" />
    </http-headers>
    <fileserve>1</fileserve>
    <paths>
        <basedir>/usr/share/icecast2</basedir>
        <logdir>/var/log/icecast2</logdir>
        <webroot>/usr/share/icecast2/web</webroot>
        <adminroot>/usr/share/icecast2/admin</adminroot>
        <alias source="/" destination="/status.xsl"/>
    </paths>
    <logging>
        <accesslog>access.log</accesslog>
        <errorlog>error.log</errorlog>
        <loglevel>3</loglevel>
        <logsize>10000</logsize>
    </logging>
    <security>
        <chroot>0</chroot>
        <changeowner>
            <user>icecast2</user>
            <group>icecast</group>
        </changeowner>
    </security>
    <mount>
        <mount-name>${ICECAST_MOUNT}</mount-name>
        <fallback-mount>/fallback</fallback-mount>
        <fallback-override>1</fallback-override>
    </mount>
</icecast>
EOF

# The HLS output writes its playlist and segments into the Icecast webroot, so the directory must exist before
# Liquidsoap starts. Icecast serves it under /hls/ (deploy/cumulus.nginx.conf).
mkdir -p /usr/share/icecast2/web/hls

# Fallback feeder: a separate ffmpeg process that loops the 30 s station loop onto /fallback. Icecast moves listeners
# there when the Liquidsoap source on ICECAST_MOUNT drops (fallback-override 1), so their connection keeps streaming
# while Liquidsoap restarts. It is not a Liquidsoap output, so it survives the Liquidsoap child. The loop retries
# until Icecast accepts the source (it is not up yet) and starts it again if it exits.
while true; do ffmpeg -hide_banner -loglevel error -re -stream_loop -1 -i /app/station-loop.mp3 -c copy -content_type audio/mpeg -f mp3 icecast://source:${PASS}@127.0.0.1:${ICECAST_PORT}/fallback; sleep 1; done &

# Icecast only: it is this container's main process, and no API or engine starts.
if [ "$PALAZZO_ROLE" = icecast ]; then
    echo "Icecast only, on port ${ICECAST_PORT}"
    exec icecast2 -c /etc/icecast2/icecast.xml
fi

# Start Icecast in the background.
icecast2 -c /etc/icecast2/icecast.xml -b
echo "Icecast started on port ${ICECAST_PORT}"

# Hand control to the Node.js process.
exec "$@"
