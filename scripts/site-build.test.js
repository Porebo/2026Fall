const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

function fixture(t, date) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-build-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const scripts = path.join(dir, "scripts");
  fs.mkdirSync(scripts);
  const cli = path.join(scripts, "site-build.js");
  const nav = path.join(scripts, "site-nav.js");
  const log = path.join(dir, "build-log.json");
  fs.copyFileSync(path.join(__dirname, "site-build.js"), cli);
  fs.writeFileSync(nav, 'var SITE_BUILD = "unversioned";\n');
  fs.writeFileSync(path.join(dir, "clock.js"), `
    const RealDate = Date;
    global.Date = class extends RealDate {
      constructor() { super(${JSON.stringify(date + "T12:00:00")}); }
    };
  `);
  return {
    nav,
    log,
    run: summary => spawnSync(process.execPath, [
      "--require", path.join(dir, "clock.js"), cli, "prepare", summary
    ], { encoding: "utf8" })
  };
}

test("the first build of the day starts at 1 and later builds increment", t => {
  const repo = fixture(t, "2026-12-20");
  fs.writeFileSync(repo.nav, 'var SITE_BUILD = "2026-12-19-9";\n');
  fs.writeFileSync(repo.log, JSON.stringify([{ version: "2026-12-19-9", summary: "Previous day" }]));
  for (const summary of ["New content", "Updated feature"]) {
    const result = repo.run(summary);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(repo.log, "utf8")), [
    { version: "2026-12-20-2", summary: "Updated feature" },
    { version: "2026-12-20-1", summary: "New content" },
    { version: "2026-12-19-9", summary: "Previous day" }
  ]);
  assert.match(fs.readFileSync(repo.nav, "utf8"), /"2026-12-20-2"/);
});

test("a mismatched running version and log cannot be released", t => {
  const repo = fixture(t, "2026-12-20");
  const source = JSON.stringify([{ version: "2026-12-20-1", summary: "Already prepared" }]);
  fs.writeFileSync(repo.log, source);
  const result = repo.run("Another change");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the build log/);
  assert.equal(fs.readFileSync(repo.log, "utf8"), source);
  assert.match(fs.readFileSync(repo.nav, "utf8"), /"unversioned"/);
});
