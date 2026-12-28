const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const workflowPath = join(process.cwd(), '.github', 'workflows', 'deploy.yml');

test('Cumulus acquires the shared host deploy lock before host operations', async () => {
  const script = await readFile(join(process.cwd(), 'deploy', 'cumulus.sh'), 'utf8');
  const descriptor = script.indexOf('exec 9>>/var/lock/macondo-deploy.lock');
  const lock = script.indexOf('flock -w 900 9');
  const timeout = script.indexOf("another deploy holds the host lock.");
  const secrets = script.indexOf('aws secretsmanager');
  const docker = script.indexOf('docker ');

  assert.notEqual(descriptor, -1);
  assert.notEqual(lock, -1);
  assert.notEqual(timeout, -1);
  assert.ok(descriptor < secrets);
  assert.ok(lock < secrets);
  assert.ok(descriptor < docker);
  assert.ok(lock < docker);
  assert.ok(lock < timeout);
});

test('deployment fails before replacing production when prerequisites are absent', async () => {
  const workflow = await readFile(workflowPath, 'utf8');
  const failFast = workflow.indexOf('set -eu');
  const network = workflow.indexOf(
    'docker network inspect broadcast-control >/dev/null',
  );
  const fillerVolume = workflow.indexOf(
    'docker volume create palazzo-fillers >/dev/null',
  );
  const replacement = workflow.indexOf('docker stop palazzo');

  assert.notEqual(failFast, -1);
  assert.ok(failFast < network);
  assert.ok(network < fillerVolume);
  assert.ok(fillerVolume < replacement);
});

test('deployment verifies a candidate and retains a rollback container', async () => {
  const workflow = await readFile(workflowPath, 'utf8');

  assert.match(workflow, /--name palazzo-candidate/);
  assert.match(workflow, /transport not ready/);
  assert.match(workflow, /docker rename palazzo palazzo-rollback/);
  assert.match(workflow, /rolling back/);
  assert.match(workflow, /palazzo:\$\{\{ github\.sha \}\}/);
  assert.match(workflow, /--build-arg BUILD_VERSION=\$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(workflow, /control-token|PALAZZO_CONTROL_TOKEN/);
  assert.match(workflow, /palazzo-fillers:\/var\/lib\/palazzo\/fillers/);
  assert.doesNotMatch(workflow, /\/opt\/palazzo/);
});

// gaulatti/palazzo#45: the media relay binds 127.0.0.1 on an ephemeral port
// inside the container. No deploy path or Compose file publishes anything but
// the API and Icecast, and production never sets the local-only allowance.
test('deployments publish only the API and Icecast and never allow private media', async () => {
  const files = ['.github/workflows/deploy.yml', 'deploy/cumulus.sh', 'compose.yml'];
  for (const file of files) {
    const text = await readFile(join(process.cwd(), file), 'utf8');
    const published = [...text.matchAll(/(?:^|\s)(?:-p|--publish)\s+((?:\d+\.){3}\d+:.+?)\s*\\?$|^\s*-\s*"(127\.0\.0\.1:[^"]+)"/gm)].map((m) => (m[1] ?? m[2]).trim());
    assert.ok(published.length >= 2, `${file} lists its published ports`);
    for (const port of published) {
      // Loopback-only publishes of the form 127.0.0.1:<port>:<port> are not public (the lead's ruling on gaulatti/palazzo#45).
      const loopbackOnly = /^127\.0\.0\.1:(\d+):\1$/.test(port);
      assert.ok(
        loopbackOnly || /:(3100|8000|\$\{ICECAST_PORT:-8000\})$/.test(port),
        `${file} publishes ${port}`,
      );
    }
    if (file !== 'compose.yml') assert.doesNotMatch(text, /PALAZZO_MEDIA_ALLOW_PRIVATE/, file);
  }
});

test('the deploy log marks when the old instance stops and the new one is ready', async () => {
  const script = await readFile(join(process.cwd(), 'deploy', 'cumulus.sh'), 'utf8');
  const stop = script.indexOf('echo "PALAZZO_STOP');
  const ready = script.indexOf('echo "PALAZZO_READY');
  assert.ok(stop !== -1 && stop < script.indexOf('docker stop palazzo'));
  assert.ok(ready > script.indexOf('deployed_ready=true'));
});

// The Cumulus path is the live deploy (vars.ON_PREMISES is false). The
// on-premises branch of deploy.yml gains the same line in a workflow change;
// without it the allowance still fails closed there, since NODE_ENV is unset.
test('every Cumulus production and candidate container runs with NODE_ENV=production', async () => {
  for (const file of ['deploy/cumulus.sh']) {
    const text = await readFile(join(process.cwd(), file), 'utf8');
    const runs = text.split(/docker (?:run -d|create) --name /).slice(1);
    assert.ok(runs.length >= 2, `${file} starts a candidate and a production container`);
    for (const run of runs) {
      // One docker run command ends at its image argument.
      const end = run.search(/"\$(image|IMAGE)"/);
      assert.notEqual(end, -1, `${file}: a docker run without its image`);
      const command = run.slice(0, end);
      assert.match(command, /NODE_ENV=production/, `${file}: ${run.split(/\s/)[0]}`);
    }
  }
});

// The off-air window ends at READY, so the production readiness check polls
// every 0.5 s instead of every 2 s (the candidate's check is not off air).
test('the production readiness check polls every half second within a comparable ceiling', async () => {
  const script = await readFile(join(process.cwd(), 'deploy', 'cumulus.sh'), 'utf8');
  const production = script.slice(script.indexOf('deployed_ready=false'), script.indexOf('if [ "$deployed_ready"'));
  assert.match(production, /seq 1 120/);
  assert.match(production, /sleep 0\.5\n/);
  assert.doesNotMatch(production, /sleep 2\n/);
  const candidate = script.slice(script.indexOf('candidate_ready=false'), script.indexOf('if [ "$candidate_ready"'));
  assert.match(candidate, /sleep 2\n/);
});

// gaulatti/palazzo#74: a new container's script check is off air for seconds
// with an empty engine cache. The candidate checks the same script, so both
// share one cache volume and production starts warm.
test('the candidate and production share the Liquidsoap script cache', async () => {
  const mount = '--volume palazzo-liquidsoap-cache:/root/.cache/liquidsoap';
  for (const file of ['deploy/cumulus.sh', '.github/workflows/deploy.yml']) {
    const text = await readFile(join(process.cwd(), file), 'utf8');
    // The engine containers: palazzo-icecast-next runs Icecast only and has no script to cache (gaulatti/palazzo#91).
    const runs = text.split(/docker (?:run -d|create) --name /).slice(1).filter((run) => !run.startsWith('palazzo-icecast-next'));
    assert.equal(runs.length, 2, file);
    for (const run of runs) assert.ok(run.slice(0, run.search(/"\$(image|IMAGE)"/)).includes(mount), `${file}: ${run.split(/\s/)[0]}`);
  }
});

// gaulatti/palazzo#74: only the start of the replacement is off air.
test('the replacement is created before the old container stops and starts after it', async () => {
  const script = await readFile(join(process.cwd(), 'deploy', 'cumulus.sh'), 'utf8');
  const order = [
    'docker create --name palazzo-next',
    'docker stop palazzo',
    'docker rename palazzo palazzo-rollback',
    'docker rename palazzo-next palazzo && docker start palazzo',
    'deployed_ready=false',
  ].map((step) => script.indexOf(step));
  assert.ok(order.every((at) => at !== -1), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

// gaulatti/palazzo#91: Icecast is its own long-lived container, so an engine release leaves listeners connected.
test('an engine release keeps the Icecast container and replaces it only when its revision changed', async () => {
  const script = await readFile(join(process.cwd(), 'deploy', 'cumulus.sh'), 'utf8');
  const engine = script.slice(script.indexOf('docker create --name palazzo-next'), script.indexOf('if [ "$replace_icecast" = true ]; then\n  docker create'));
  assert.doesNotMatch(engine, /-p 127\.0\.0\.1:8000:8000/, 'the engine no longer publishes the Icecast port');
  assert.match(engine, /-e ICECAST_HOST=palazzo-icecast \\\n/);
  assert.match(engine, /--volume palazzo-hls:\/usr\/share\/icecast2\/web\/hls \\\n/);
  const icecast = script.slice(script.indexOf('docker create --name palazzo-icecast-next'), script.indexOf('rollback_available=false'));
  for (const argument of ['-p 127.0.0.1:8000:8000', '-e PALAZZO_ROLE=icecast', '--label "palazzo.icecast-rev=$icecast_rev"', '--volume palazzo-hls:/usr/share/icecast2/web/hls', '--restart=always']) {
    assert.ok(icecast.includes(argument), argument);
  }
  // Kept when the running one has the image's revision; the candidate still runs its own, private Icecast.
  assert.match(script, /icecast_rev="\$\(docker run --rm --entrypoint cat "\$image" \/app\/icecast\.rev\)"/);
  assert.match(script, /index \.Config\.Labels "palazzo\.icecast-rev"/);
  assert.match(script, /PALAZZO_ICECAST_KEPT/);
  const candidate = script.slice(script.indexOf('docker run -d --name palazzo-candidate'), script.indexOf('candidate_ready=false'));
  // The candidate checks production's script (same Icecast host in it) against its own Icecast, and publishes nothing.
  assert.doesNotMatch(candidate, /-e ICECAST_HOST|-e PALAZZO_ROLE|-p /);
  assert.match(candidate, /--add-host palazzo-icecast:127\.0\.0\.1 \\\n {2}"\$image" env ICECAST_HOST=palazzo-icecast node dist\/main\.js\n/);
  // The old engine stops before a replaced Icecast takes port 8000, and a failure puts both back.
  const order = ['docker stop palazzo\n', 'docker rename palazzo-icecast-next palazzo-icecast', 'docker rename palazzo-next palazzo'].map((line) => script.indexOf(line));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every((at) => at !== -1));
  const restore = script.slice(script.indexOf('restore_previous() {'), script.indexOf('if docker inspect palazzo >/dev/null 2>&1; then\n  # The engine stops here'));
  assert.ok(restore.indexOf('docker rm -f palazzo-icecast') < restore.indexOf('docker start palazzo\n'), 'the new Icecast frees port 8000 before the old engine starts');
  assert.equal(script.split('restore_previous\n').length - 1, 3, 'every failure after the stop restores');
});
