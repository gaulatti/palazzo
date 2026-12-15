const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Static text checks: these read the repository files as text. They run no shell, start no service and open no network.
const root = path.join(__dirname, "..");
const entrypoint = readFileSync(path.join(root, "docker-entrypoint.sh"), "utf8");
const nginx = readFileSync(path.join(root, "deploy/cumulus.nginx.conf"), "utf8");
const readme = readFileSync(path.join(root, "README.md"), "utf8");

// The palazzo.gaulatti.com server block only, so locations on other hosts cannot satisfy the checks.
const palazzoServer = nginx
  .split(/\nserver \{/)
  .find((block) => block.includes("server_name palazzo.gaulatti.com;"));

test("the Icecast client cap is 150", () => {
  assert.ok(palazzoServer, "palazzo.gaulatti.com server block exists");
  assert.match(entrypoint, /<clients>150<\/clients>/);
  assert.doesNotMatch(entrypoint, /<clients>100<\/clients>/);
});

test("the HLS directory is created before icecast2 starts", () => {
  const mkdirAt = entrypoint.indexOf(
    "mkdir -p /usr/share/icecast2/web/hls",
  );
  const startAt = entrypoint.indexOf("icecast2 -c /etc/icecast2/icecast.xml -b");
  assert.notEqual(mkdirAt, -1, "mkdir for the HLS directory is present");
  assert.notEqual(startAt, -1, "icecast2 start line is present");
  assert.ok(mkdirAt < startAt, "mkdir runs before icecast2 starts");
});

test("nginx exposes the AAC mount and HLS under palazzo.gaulatti.com", () => {
  assert.match(
    palazzoServer,
    /location = \/stream\.aac \{\n {8}proxy_pass http:\/\/127\.0\.0\.1:8000\/stream\.aac;/,
  );
  assert.match(
    palazzoServer,
    /location \/hls\/ \{\n {8}proxy_pass http:\/\/127\.0\.0\.1:8000;/,
  );
});

test("nginx keeps the existing MP3 and root locations unchanged", () => {
  assert.match(
    palazzoServer,
    /location = \/ \{\n {8}proxy_pass http:\/\/127\.0\.0\.1:8000\/stream;/,
  );
  assert.match(
    palazzoServer,
    /location = \/stream \{\n {8}proxy_pass http:\/\/127\.0\.0\.1:8000\/stream;/,
  );
  assert.match(palazzoServer, /location \/ \{\n {8}return 404;\n {4}\}/);
});

test("README lists the MP3, AAC and HLS URLs", () => {
  assert.ok(readme.includes("http://palazzo.gaulatti.com/stream`"));
  assert.ok(readme.includes("http://palazzo.gaulatti.com/stream.aac`"));
  assert.ok(readme.includes("http://palazzo.gaulatti.com/hls/stream.m3u8`"));
});
