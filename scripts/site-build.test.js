const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-build-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const scripts = path.join(dir, "scripts");
  fs.mkdirSync(scripts);
  const cli = path.join(scripts, "site-build.js");
  const nav = path.join(scripts, "site-nav.js");
  const log = path.join(dir, "build-log.json");
  const output = path.join(dir, "output");
  const clock = path.join(dir, "clock.js");
  fs.copyFileSync(path.join(__dirname, "site-build.js"), cli);
  fs.writeFileSync(nav, 'var SITE_BUILD = "unversioned";\n');
  fs.writeFileSync(clock, `
    const RealDate = Date;
    global.Date = class extends RealDate {
      constructor() { super("2026-12-21T03:00:00Z"); }
    };
    global.fetch = async url => {
      if (url.pathname !== "/semester/build-log.json") {
        throw new Error("Unexpected request URL: " + url);
      }
      return new Response(null, { status: 404 });
    };
  `);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Build test");
  git("config", "user.email", "build-test@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  git("commit", "--quiet", "--allow-empty", "-m", "Existing site");
  return {
    git, nav, log, output,
    tag: (version, summary) => git("tag", "-a", version, "-m", summary),
    commit: (title, body) => git("commit", "--quiet", "--allow-empty", "-m", title, ...(body ? ["-m", body] : [])),
    run: (base = "", site = "") => spawnSync(process.execPath, ["--require", clock, cli, "prepare"], {
      env: { ...process.env, GITHUB_OUTPUT: output, BUILD_BASE: base, BUILD_PREVIEW: "", SITE_URL: site },
      encoding: "utf8"
    })
  };
}

test("the first deployment uses the project-site path and summarizes only new commits", t => {
  const repo = fixture(t);
  const base = repo.git("rev-parse", "HEAD");
  repo.commit("Add homework page");
  repo.commit("Automate build publishing");
  const result = repo.run(base, "https://example.test/semester");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(repo.log, "utf8")), [
    { version: "2026-12-20-1", summary: "Add homework page; Automate build publishing" }
  ]);
});

test("the first Pacific build of the day starts at 1 and uses the PR title", t => {
  const repo = fixture(t);
  repo.tag("2026-12-19-9", "Previous day");
  repo.commit("Merge pull request #19 from feature/site", "Add automatic site builds\n\nMore details.");
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(repo.log, "utf8")), [
    { version: "2026-12-20-1", summary: "Add automatic site builds" },
    { version: "2026-12-19-9", summary: "Previous day" }
  ]);
  assert.match(fs.readFileSync(repo.nav, "utf8"), /"2026-12-20-1"/);
  assert.match(fs.readFileSync(repo.output, "utf8"), /^version=2026-12-20-1\nsummary=Add automatic site builds\n$/);
});

test("the build increments the latest same-day tag numerically and includes the unshipped changes", t => {
  const repo = fixture(t);
  repo.tag("2026-12-20-9", "Ninth build");
  repo.commit("Update notes");
  repo.tag("2026-12-20-10", "Tenth build");
  repo.commit("Add homework page");
  repo.commit("Update navigation");
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(repo.log, "utf8")), [
    { version: "2026-12-20-11", summary: "Add homework page; Update navigation" },
    { version: "2026-12-20-10", summary: "Tenth build" },
    { version: "2026-12-20-9", summary: "Ninth build" }
  ]);
});

test("rerunning an older release cannot publish over the latest build", t => {
  const repo = fixture(t);
  const old = repo.git("rev-parse", "HEAD");
  repo.commit("Publish a new build");
  repo.tag("2026-12-20-1", "New build");
  repo.git("checkout", "--quiet", "--detach", old);
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already covers it/);
  assert.equal(fs.existsSync(repo.output), false);
  assert.equal(fs.existsSync(repo.log), false);
});
