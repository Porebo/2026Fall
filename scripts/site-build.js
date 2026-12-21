const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const logFile = "build-log.json";
const navFile = "scripts/site-nav.js";
const buildMarker = /var SITE_BUILD = "([^"]+)";/;
const versionPattern = /^(\d{4}-\d{2}-\d{2})-([1-9]\d*)$/;

function command(program, args) {
  return execFileSync(program, args, { cwd: root, encoding: "utf8" }).trim();
}

function readLog(source) {
  const builds = JSON.parse(source);
  if (!Array.isArray(builds) || !builds.every(build =>
    build && versionPattern.test(build.version) &&
    typeof build.summary === "string" && build.summary.trim())) {
    throw new Error("Invalid build log.");
  }
  return builds;
}

function prepare(summary) {
  if (!summary?.trim() || /[\r\n]/.test(summary)) {
    throw new Error("Provide a short single-line summary.");
  }
  const logPath = path.join(root, logFile);
  const navPath = path.join(root, navFile);
  const builds = existsSync(logPath) ? readLog(readFileSync(logPath, "utf8")) : [];
  const nav = readFileSync(navPath, "utf8");
  if (nav.match(buildMarker)?.[1] !== (builds[0]?.version ?? "unversioned")) {
    throw new Error("The navigation version does not match the build log.");
  }
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(part => String(part).padStart(2, "0")).join("-");
  if (builds[0]?.version.slice(0, 10) > day) {
    throw new Error("The latest build is dated after today; check the release machine's clock.");
  }
  const latestToday = builds.reduce((highest, build) => {
    const [, buildDay, number] = versionPattern.exec(build.version);
    return buildDay === day ? Math.max(highest, Number(number)) : highest;
  }, 0);
  const version = `${day}-${latestToday + 1}`;
  builds.unshift({ version, summary: summary.trim() });
  writeFileSync(logPath, JSON.stringify(builds, null, 2) + "\n");
  writeFileSync(navPath, nav.replace(buildMarker, `var SITE_BUILD = "${version}";`));
  console.log(`Prepared ${version}. Commit the build log and navigation script with the release.`);
}

async function tagPublishedBuild() {
  command("git", ["fetch", "origin", "main"]);
  const commit = command("git", ["rev-parse", "origin/main"]);
  const builds = readLog(command("git", ["show", `${commit}:${logFile}`]));
  const version = builds[0]?.version;
  if (!version || command("git", ["show", `${commit}:${navFile}`]).match(buildMarker)?.[1] !== version) {
    throw new Error("The version on origin/main does not match its build log.");
  }
  const versionCommit = command("git", ["log", "--first-parent", "-1", "--format=%H",
    "-S", `"version": "${version}"`, commit, "--", logFile]);
  if (versionCommit !== commit) {
    throw new Error("The tip of origin/main did not introduce this version. Tag a build before publishing the next change.");
  }
  const deployment = JSON.parse(command("gh", ["api", "repos/{owner}/{repo}/pages/builds/latest"]));
  if (deployment.status !== "built" || deployment.commit !== commit) {
    throw new Error("GitHub Pages has not finished deploying this commit.");
  }
  const site = JSON.parse(command("gh", ["api", "repos/{owner}/{repo}/pages"]));
  const check = Date.now();
  async function fetchPublished(file) {
    const url = new URL(file, site.html_url);
    url.searchParams.set("verify", check);
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`GitHub Pages returned HTTP ${response.status} for ${file}.`);
    }
    return response.text();
  }
  const [publishedLog, publishedNav] = await Promise.all([fetchPublished(logFile), fetchPublished(navFile)]);
  if (readLog(publishedLog)[0]?.version !== version || publishedNav.match(buildMarker)?.[1] !== version) {
    throw new Error(`GitHub Pages is not serving ${version} yet.`);
  }
  execFileSync("git", ["push", "origin", `${commit}:refs/tags/${version}`], { cwd: root, stdio: "inherit" });
  console.log(`Published and tagged ${version} on GitHub.`);
}

async function main() {
  const [action, summary, ...extra] = process.argv.slice(2);
  if (action === "prepare" && !extra.length) {
    prepare(summary);
  } else if (action === "tag" && summary === undefined) {
    await tagPublishedBuild();
  } else {
    throw new Error('Usage: node scripts/site-build.js prepare "Short summary" | tag');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
