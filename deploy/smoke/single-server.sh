#!/usr/bin/env bash
# Run only on a disposable Linux amd64 Docker host.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
: "${RUNNER_TEMP:?Use a disposable CI runner}"
: "${INSTALL_VERSION:=0.3.0}" "${UPDATE_VERSION:=0.3.1}"
[[ "$INSTALL_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$UPDATE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
work=$(mktemp -d "$RUNNER_TEMP/single-server.XXXXXXXX")
export SMOKE_PORT=${SMOKE_PORT:-8080}
registry_port=${SMOKE_REGISTRY_PORT:-5000}
registry=127.0.0.1:$registry_port
registry_container=runbook-single-server-registry
overlap_network="runbook-smoke-overlap-${work##*.}"
owner=owner@example.test
project=
install_id=
cli="$work/bin/runbook"
export CARGO_TARGET_DIR="$PWD/target-v031ss"

cleanup() {
  local result=$?
  if [[ -x "$cli" && -f "$work/data/install.json" ]]; then
    install_id=$(jq -er '.id' "$work/data/install.json" 2>/dev/null || true)
    if [[ -n "$install_id" ]]; then
      "$cli" server uninstall --data-dir "$work/data" --purge --confirm-install "$install_id" >/dev/null 2>&1 || true
    fi
  fi
  docker network rm "$overlap_network" >/dev/null 2>&1 || true
  docker rm -fv "$registry_container" >/dev/null 2>&1 || true
  rm -rf -- "$work" "$CARGO_TARGET_DIR"
  if (( result != 0 )); then
    echo "Single-server smoke failed during ${stage:-setup}. Secret-bearing files were kept out of the job log." >&2
  fi
}
trap cleanup EXIT

stage="local image builds"
docker run -d --rm --name "$registry_container" -p "127.0.0.1:$registry_port:5000" registry:2.8.3 >/dev/null
for attempt in {1..20}; do
  if curl -fsS "http://$registry/v2/" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://$registry/v2/" >/dev/null
image() {
  local name=$1 dockerfile=$2 archive=$3 ref="$registry/runbook-$1" digest
  docker buildx build --platform linux/amd64 --provenance=false --file "$dockerfile" \
    --tag "$ref:smoke" --output "type=oci,dest=$archive" . >&2
  digest=$(node scripts/release/release.mjs oci-digest "$archive")
  scripts/release/push-image.sh --dest-tls-verify=false --digestfile "$work/pushed" \
    "oci-archive:$archive" "docker://$ref:smoke" >&2
  test "$(cat "$work/pushed")" = "$digest"
  echo "$ref@$digest"
}
core=$(image core Dockerfile "$work/core.tar"); rm "$work/core.tar"
runner=$(image runner runner/Dockerfile "$work/runner.tar"); rm "$work/runner.tar"
sandbox=$(image sandbox runner/sandbox.Dockerfile "$work/sandbox.tar"); rm "$work/sandbox.tar"
for kind in python312 python313 node24 node26; do
  image "function-$kind" "runner/function-$kind.Dockerfile" "$work/function-$kind.tar" >/dev/null
done

package_cli() {
  local version=$1 core_image=$2 destination=$3 asset
  mkdir -p "$destination"
  RUNBOOK_RELEASE_IMAGES=$(jq -cn --arg version "$version" --arg core "$core_image" --arg runner "$runner" \
    --arg sandbox "$sandbox" --slurpfile functions "$work/function-images.json" \
    '{version:$version,core:$core,runner:$runner,sandbox:$sandbox,functions:$functions[0]}') \
    cargo build --locked -p runbook-cli --bin runbook
  asset="runbook-cli-$version-linux-x86_64.tar.gz"
  tar -C "$CARGO_TARGET_DIR/debug" -czf "$destination/$asset" runbook
  (cd "$destination" && sha256sum "$asset" > SHA256SUMS)
}
stage="checksummed local CLI releases"
# Both releases use the same runtime images. Keep the environment pins stable so
# the published runbook can use its original pin after updating.
node runner/scripts/function-image-catalog.mjs "$INSTALL_VERSION" "$work" \
  "$registry/runbook-function" "$work/function-images.json" >/dev/null
package_cli "$INSTALL_VERSION" "$core" "$work/initial"
package_cli "$UPDATE_VERSION" "$core" "$work/next"
# The runner image cannot perform a native core migration. Use it as the
# core image in a separate smoke release to exercise explicit recovery.
package_cli "$UPDATE_VERSION" "$runner" "$work/failure"
package_cli "$UPDATE_VERSION" "$registry/runbook-missing@${core##*@}" "$work/pull-failure"
rm "$work"/function-*.tar

stage="install.sh --all"
sed "s/^release_version=.*/release_version='$INSTALL_VERSION'/" install.sh > "$work/install.sh"
tick=$SECONDS
RUNBOOK_DOWNLOAD_BASE="file://$work/initial" RUNBOOK_INSTALL_DIR="$work/bin" \
  sh -s -- --all --port "$SMOKE_PORT" --data-dir "$work/data" --non-interactive --owner-email "$owner" \
  < "$work/install.sh" > "$work/initial.link" 2>"$work/install.err"
install_seconds=$((SECONDS - tick))
test "$install_seconds" -le 300
install_id=$(jq -er '.id' "$work/data/install.json")
jq -e --argjson port "$SMOKE_PORT" '.port == $port' "$work/data/install.json" >/dev/null
project=$(jq -er '.project' "$work/data/install.json")
grep -qx 'Runbook Runner online' "$work/initial.link"
grep -qx 'Anthropic Runner online · Claude API setup required' "$work/initial.link"
# Loopback is the only published address in a loopback installation.
server=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=server)
docker inspect "$server" --format '{{json .HostConfig.PortBindings}}' |
  jq -e --arg port "$SMOKE_PORT" '. == {"8080/tcp":[{"HostIp":"127.0.0.1","HostPort":$port}]}' >/dev/null
docker run --rm --add-host host.docker.internal:host-gateway -e SMOKE_PORT --entrypoint node "$runner" -e '
  fetch(`http://host.docker.internal:${process.env.SMOKE_PORT}/health/live`, {signal: AbortSignal.timeout(3000)})
    .then(() => process.exitCode = 1, () => {});'

docker_logs() {
  local id
  for id in $(docker ps -aq --filter "label=com.docker.compose.project=$project"); do
    docker logs "$id" >> "$work/containers.log" 2>&1
  done
}

stage="review and run a published function"
python3 deploy/smoke/single-server.py initial "$work"
docker_logs

stage="target pull failure leaves the original release serving"
if RUNBOOK_DOWNLOAD_BASE="file://$work/pull-failure" "$cli" server update --to "$UPDATE_VERSION" --data-dir "$work/data" > "$work/pull.out" 2>"$work/pull.err"; then
  echo "A release with an unavailable image was accepted." >&2
  exit 1
fi
grep -Fq "Pull failed for $registry/runbook-missing@" "$work/pull.err"
"$cli" server status --data-dir "$work/data" --json |
  jq -e --arg version "$INSTALL_VERSION" '.release == $version and .recovery_backup == null and .last_verified_backup == null' >/dev/null
curl -fsS --max-time 3 "http://localhost:$SMOKE_PORT/health/ready" >/dev/null

stage="backup and update both databases"
runner_sql() {
  docker exec "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=runner-postgres)" \
    sh -ec 'exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' -- "$1"
}
runner_sql "CREATE TABLE public.install_smoke(value text); INSERT INTO public.install_smoke VALUES ('before update');" >/dev/null
"$cli" server signin-link --data-dir "$work/data" > "$work/rewound.link"
RUNBOOK_DOWNLOAD_BASE="file://$work/next" "$cli" server update --to "$UPDATE_VERSION" --data-dir "$work/data" > "$work/update.out" 2>"$work/update.err"
"$cli" server status --data-dir "$work/data" --json > "$work/status" 2> "$work/status.err"
grep -Fq "Using cached Runbook CLI $UPDATE_VERSION." "$work/status.err"
jq -e --arg version "$UPDATE_VERSION" '.release == $version and (.last_verified_backup | type == "string")' "$work/status" >/dev/null
backup=$(jq -er '.last_verified_backup' "$work/status")
python3 deploy/smoke/single-server.py updated "$work"
docker_logs
runner_sql "UPDATE public.install_smoke SET value = 'after update';" >/dev/null

stage="restore the previous release and revoke restored grants"
if "$cli" server restore --backup "$backup" --data-dir "$work/data" > "$work/restore.out" 2>"$work/restore.err"; then
  echo "Restore overwrote a healthy installation without confirmation." >&2
  exit 1
fi
grep -Fq -- "--confirm-install $install_id" "$work/restore.err"
test "$(runner_sql 'SELECT value FROM public.install_smoke')" = 'after update'
"$cli" server restore --backup "$backup" --data-dir "$work/data" --confirm-install "$install_id" > "$work/restore.out" 2>"$work/restore.err"
safety=$("$cli" server status --data-dir "$work/data" --json |
  jq -er --arg version "$INSTALL_VERSION" '. | select(.release == $version) | .last_verified_backup')
test "$safety" != "$backup"
test -s "$work/data/backups/$safety/runner.dump"
test "$(runner_sql 'SELECT value FROM public.install_smoke')" = 'before update'
"$cli" server signin-link --data-dir "$work/data" > "$work/restored.link"
python3 deploy/smoke/single-server.py restored "$work"

stage="activation refuses to migrate while writers are running"
if (
  flock -x 9
  RUNBOOK_UPDATE_LOCK_FD=9 "$work/data/releases/$UPDATE_VERSION/runbook" server __update-v1 \
    --data-dir "$work/data" --to "$UPDATE_VERSION" --backup "$safety"
) 9<>"$work/data/install.lock" > "$work/live-update.out" 2> "$work/live-update.err"; then
  echo "The update phase accepted running writer containers." >&2
  exit 1
fi
grep -Fq 'Stop the serving stack and one-off jobs before running update migrations.' "$work/live-update.err"
"$cli" server status --data-dir "$work/data" --json | jq -e '.recovery_backup == null' >/dev/null

stage="explicit recovery after a failed migration"
if RUNBOOK_DOWNLOAD_BASE="file://$work/failure" "$cli" server update --to "$UPDATE_VERSION" --data-dir "$work/data" > "$work/failure.out" 2>"$work/failure.err"; then
  echo "A release with a broken core migration was accepted." >&2
  exit 1
fi
grep -q 'Core database migration failed' "$work/failure.err"
failed_backup=$("$cli" server status --data-dir "$work/data" --json | jq -er '.recovery_backup')
grep -Fq "runbook server restore --backup $failed_backup" "$work/failure.err"
! curl -fsS --max-time 3 "http://localhost:$SMOKE_PORT/health/ready" >/dev/null 2>&1
"$cli" server restore --backup "$failed_backup" --data-dir "$work/data" > "$work/recovery.out" 2>"$work/recovery.err"
test "$(runner_sql 'SELECT value FROM public.install_smoke')" = 'before update'

stage="keep-data uninstall and rerun after a subnet overlap"
docker_logs
"$cli" server uninstall --data-dir "$work/data"
test -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project")"
test -d "$work/data/secrets"
old_subnet=$(jq -er '.networks.runner + [0] | map(tostring) | join(".") + "/24"' "$work/data/install.json")
docker network create --subnet "$old_subnet" "$overlap_network" >/dev/null
"$cli" server up --data-dir "$work/data" --non-interactive --owner-email "$owner" > "$work/rerun.link" 2>"$work/rerun.err"
new_subnet=$(jq -er '.networks.runner + [0] | map(tostring) | join(".") + "/24"' "$work/data/install.json")
test "$new_subnet" != "$old_subnet"
docker network rm "$overlap_network" >/dev/null
python3 deploy/smoke/single-server.py rerun "$work"
docker_logs
python3 deploy/smoke/single-server.py logs "$work"

stage="confirmed purge"
"$cli" server uninstall --data-dir "$work/data" --purge --confirm-install "$install_id"
test ! -e "$work/data/secrets"
test -f "$work/data/backups/$backup/backup.json"
for label in "com.docker.compose.project=$project" "runbook.install.$install_id=1"; do
  test -z "$(docker container ls -aq --filter "label=$label")"
  test -z "$(docker network ls -q --filter "label=$label")"
  test -z "$(docker volume ls -q --filter "label=$label")"
done
jq -n --argjson install_seconds "$install_seconds" --argjson function_seconds "$(jq '.function_seconds' "$work/state.json")" \
  '{install_seconds:$install_seconds, function_seconds:$function_seconds, runners:2, update:true, restore:true, failed_migration_recovered:true, uninstall:true}' \
  > "$RUNNER_TEMP/single-server-results.json"
cat "$RUNNER_TEMP/single-server-results.json"
