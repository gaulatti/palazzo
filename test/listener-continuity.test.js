const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Static text checks (gaulatti/palazzo#94-1): these read the repository files as text. They run no shell, start no
// service and open no network, database or cache. The real-container check is test/runtime/verify-fallback.sh.
const root = path.join(__dirname, "..");
const entrypoint = readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");
const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");

// The generated icecast.xml is the heredoc between `cat > /etc/icecast2/icecast.xml` and its closing EOF line.
const icecastXml = entrypoint.slice(
  entrypoint.indexOf("cat > /etc/icecast2/icecast.xml << EOF"),
  entrypoint.indexOf("\nEOF\n"),
);

test("the Icecast config defines the mount with the fallback mount and override", () => {
  assert.match(
    icecastXml,
    /<mount>\n\s*<mount-name>\$\{ICECAST_MOUNT\}<\/mount-name>\n\s*<fallback-mount>\/fallback<\/fallback-mount>\n\s*<fallback-override>1<\/fallback-override>\n\s*<\/mount>/,
  );
});

test("the Icecast source limit is 3: Liquidsoap MP3, Liquidsoap AAC and the fallback feeder", () => {
  assert.match(icecastXml, /<sources>3<\/sources>/);
  assert.doesNotMatch(icecastXml, /<sources>2<\/sources>/);
});

test("the mount defaults to /stream and is the same value Liquidsoap publishes to", () => {
  assert.match(entrypoint, /^ICECAST_MOUNT="\$\{ICECAST_MOUNT:-\/stream\}"$/m);
});

test("ICECAST_PORT stays the listen port and the 127.0.0.1:8000 default", () => {
  assert.match(entrypoint, /^ICECAST_PORT="\$\{ICECAST_PORT:-8000\}"$/m);
  assert.match(icecastXml, /<listen-socket>\n\s*<port>\$\{ICECAST_PORT\}<\/port>\n\s*<\/listen-socket>/);
});

test("the fallback feeder is a respawn loop targeting /fallback on the source password", () => {
  const feeder = entrypoint.match(/^while true; do ffmpeg .*; sleep 1; done &$/m);
  assert.ok(feeder, "feeder respawn loop is present and backgrounded");
  assert.match(feeder[0], /-stream_loop -1/);
  assert.match(feeder[0], /-i \/app\/station-loop\.mp3/);
  assert.match(feeder[0], /icecast:\/\/source:\$\{PASS\}@127\.0\.0\.1:\$\{ICECAST_PORT\}\/fallback/);
});

test("the feeder starts before icecast2 and the Node process takes over after", () => {
  const feederAt = entrypoint.indexOf("while true; do ffmpeg");
  const startAt = entrypoint.indexOf("icecast2 -c /etc/icecast2/icecast.xml -b");
  const execAt = entrypoint.indexOf('exec "$@"');
  assert.notEqual(feederAt, -1);
  assert.ok(feederAt < startAt, "feeder is started before icecast2 -b");
  assert.ok(startAt < execAt, "icecast2 starts before the Node exec");
});

test("the Dockerfile generates the 30 s station loop at build time", () => {
  const loop = dockerfile.match(/^RUN ffmpeg .* \/app\/station-loop\.mp3$/m);
  assert.ok(loop, "a RUN writes /app/station-loop.mp3");
  assert.match(loop[0], /-f lavfi -i sine=/);
  assert.match(loop[0], /-t 30(?=\s)/);
  assert.match(loop[0], /-ac 2 -ar 44100 -b:a 128k/);
  assert.ok(
    dockerfile.indexOf("mkdir -p /var/lib/palazzo/fillers") < dockerfile.indexOf("/app/station-loop.mp3"),
    "the loop is generated after the fillers directory RUN",
  );
});

test("no binary station loop is committed", () => {
  assert.doesNotMatch(dockerfile, /COPY[^\n]*station-loop/);
});
