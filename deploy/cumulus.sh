#!/usr/bin/env bash

set -euo pipefail

ghcr_user="$1"
ghcr_token_base64="$2"
icecast_secret_id="$3"
image="$4"
nginx_config_base64="$5"
program_id="$6"
docker_config_dir='/tmp/palazzo-docker-config'

# Serialize host deploys (gaulatti/palazzo#96).
exec 9>>/var/lock/macondo-deploy.lock
if ! flock -w 900 9; then
  echo 'another deploy holds the host lock.'
  exit 1
fi

test -n "$icecast_secret_id"
test -n "$program_id"
icecast_source_password="$(aws secretsmanager get-secret-value \
  --region us-east-1 \
  --secret-id "$icecast_secret_id" \
  --query SecretString \
  --output text)"
test -n "$icecast_source_password"

rm -rf "$docker_config_dir"
install -d -m 0700 "$docker_config_dir"
printf '%s' "$ghcr_token_base64" | base64 -d | docker --config "$docker_config_dir" login ghcr.io --username "$ghcr_user" --password-stdin
docker --config "$docker_config_dir" pull "$image"
rm -rf "$docker_config_dir"

docker network inspect broadcast-control >/dev/null 2>&1 || docker network create broadcast-control
docker volume create palazzo-fillers >/dev/null
# Liquidsoap's script cache. The candidate checks the same script production
# will run, so production starts with it warm (gaulatti/palazzo#74).
docker volume create palazzo-liquidsoap-cache >/dev/null
if docker inspect palazzo-candidate >/dev/null 2>&1 || docker inspect palazzo-rollback >/dev/null 2>&1; then
  echo 'A previous Palazzo deployment candidate or rollback container requires operator review'
  exit 1
fi

cleanup_candidate() {
  docker rm -f palazzo-candidate >/dev/null 2>&1 || true
}
trap cleanup_candidate EXIT

docker run -d --name palazzo-candidate \
  --network broadcast-control \
  --volume palazzo-liquidsoap-cache:/root/.cache/liquidsoap \
  --log-driver=local \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -e NODE_ENV=production \
  -e PALAZZO_PORT=3100 \
  -e PALAZZO_INSTANCE_ID=palazzo-production-candidate \
  -e PROGRAM_ID="$program_id" \
  -e ICECAST_PORT=8000 \
  -e ICECAST_SOURCE_PASSWORD="$icecast_source_password" \
  -e RTMP_URL=rtmp://0.0.0.0:1935/live/contribution \
  "$image"

candidate_ready=false
for _ in $(seq 1 45); do
  if docker exec palazzo-candidate node -e 'fetch("http://127.0.0.1:3100/v1/programs/"+encodeURIComponent(process.env.PROGRAM_ID)+"/playback/state").then(async response=>{const state=await response.json();if(!response.ok||state.liquidsoap?.running!==true||state.liquidsoap?.connected!==true||state.icecast?.connected!==true)throw new Error("transport not ready")}).catch(error=>{console.error(error.message);process.exit(1)})'; then
    candidate_ready=true
    break
  fi
  sleep 2
done
if [ "$candidate_ready" != true ]; then
  echo 'Palazzo candidate failed its transport and lifecycle checks'
  docker logs --tail 200 palazzo-candidate || true
  exit 1
fi

cleanup_candidate
trap - EXIT

# The replacement is created while the old container is still on air; only the
# start is left for the off-air window (gaulatti/palazzo#74). A created
# container holds no ports, and a leftover one has never run.
cleanup_next() {
  docker rm -f palazzo-next >/dev/null 2>&1 || true
}
cleanup_next
trap cleanup_next EXIT
docker create --name palazzo-next \
  --network broadcast-control \
  --volume palazzo-fillers:/var/lib/palazzo/fillers \
  --volume palazzo-liquidsoap-cache:/root/.cache/liquidsoap \
  -p 127.0.0.1:3100:3100 \
  -p 127.0.0.1:8000:8000 \
  -p 127.0.0.1:8005:8005 \
  -e NODE_ENV=production \
  -e PALAZZO_PORT=3100 \
  -e PALAZZO_INSTANCE_ID=palazzo-production \
  -e PROGRAM_ID="$program_id" \
  -e ICECAST_PORT=8000 \
  -e ICECAST_SOURCE_PASSWORD="$icecast_source_password" \
  -e RTMP_URL=rtmp://0.0.0.0:1935/live/contribution \
  --restart=always \
  --log-driver=local \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  "$image" >/dev/null

rollback_available=false
if docker inspect palazzo >/dev/null 2>&1; then
  # Off-air starts here; the ready line below ends it.
  echo "PALAZZO_STOP $(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  docker stop palazzo
  docker rename palazzo palazzo-rollback
  rollback_available=true
fi

if ! { docker rename palazzo-next palazzo && docker start palazzo >/dev/null; }; then
  docker rm -f palazzo >/dev/null 2>&1 || true
  if [ "$rollback_available" = true ]; then
    docker rename palazzo-rollback palazzo
    docker start palazzo
  fi
  exit 1
fi
trap - EXIT
unset icecast_source_password

deployed_ready=false
# Polled every 0.5 s (was 2 s) so READY follows the transport by about a
# second at most; 120 checks keep the ceiling near the old ~110 s (each check
# also costs its own docker exec).
for _ in $(seq 1 120); do
  if docker exec palazzo node -e 'fetch("http://127.0.0.1:3100/v1/programs/"+encodeURIComponent(process.env.PROGRAM_ID)+"/playback/state").then(async response=>{const state=await response.json();if(!response.ok||state.liquidsoap?.running!==true||state.liquidsoap?.connected!==true||state.icecast?.connected!==true)throw new Error("transport not ready")}).catch(error=>{console.error(error.message);process.exit(1)})'; then
    deployed_ready=true
    echo "PALAZZO_READY $(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
    break
  fi
  sleep 0.5
done
if [ "$deployed_ready" != true ]; then
  echo 'Palazzo deployment failed its transport and lifecycle checks; rolling back'
  docker logs --tail 200 palazzo || true
  docker rm -f palazzo || true
  if [ "$rollback_available" = true ]; then
    docker rename palazzo-rollback palazzo
    docker start palazzo
  fi
  exit 1
fi

if [ "$rollback_available" = true ]; then
  docker rm palazzo-rollback
fi

printf '%s' "$nginx_config_base64" | base64 -d > /tmp/cumulus-palazzo.conf
install -m 0644 /tmp/cumulus-palazzo.conf /etc/nginx/conf.d/cumulus-palazzo.conf
rm -f /tmp/cumulus-palazzo.conf
nginx -t
systemctl reload nginx
certbot --nginx --non-interactive --agree-tos --register-unsafely-without-email --redirect -d palazzo.gaulatti.com
certbot --nginx --non-interactive --agree-tos --register-unsafely-without-email --redirect -d radio.modoitaliano.fm
systemctl enable --now certbot-renew.timer

stream_status="$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' https://palazzo.gaulatti.com || true)"
test "$stream_status" = 200
radio_stream_status="$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' https://radio.modoitaliano.fm/stream || true)"
test "$radio_stream_status" = 200
echo PALAZZO_HEALTHY
