const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const logFile = "build-log.json";
const navFile = "scripts/site-nav.js";
const buildMarker = /var SITE_BUILD = "([^"]+)";/;
const versionPattern = /^\d{4}-\d{2}-\d{2}-[1-9]\d*$/;

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function firstParentContains(ancestor, commit) {
  return git("rev-list", "--first-parent", commit).split("\n").includes(ancestor);
}

function readTags() {
  return git("for-each-ref", "--sort=-version:refname",
    "--format=%(refname:short)%00%(*objectname)%00%(contents:subject)", "refs/tags")
    .split("\n")
    .map(line => line.split("\0"))
    .filter(([version]) => versionPattern.test(version))
    .map(([version, commit, summary]) => {
      if (!commit || !summary) {
        throw new Error(`Build tag ${version} must be an annotated tag with a summary.`);
      }
      return { version, commit, summary };
    });
}

function releaseSummary(base, commit) {
  const entries = git("log", "--first-parent", "-z", "--format=%s%x00%b",
    ...(base ? [`${base}..${commit}`] : ["-1", commit])).split("\0");
  const titles = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const subject = entries[i];
    const body = entries[i + 1].trim();
    const title = /^Merge pull request #\d+ /.test(subject) && body
      ? body.split(/\r?\n/)[0] : subject;
    titles.push(title.replace(/\s+/g, " ").trim());
  }
  const summary = titles.reverse().join("; ");
  if (!summary) {
    throw new Error("Could not derive a build summary from the commits.");
  }
  return summary;
}

function releaseDate() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  return ["year", "month", "day"].map(type => parts.find(part => part.type === type).value).join("-");
}

async function fetchPublished(site, file) {
  const base = new URL(site);
  if (!base.pathname.endsWith("/")) {
    base.pathname += "/";
  }
  const url = new URL(file, base);
  url.searchParams.set("build-check", Date.now());
  return fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10000) });
}

async function liveBuild(site) {
  const response = await fetchPublished(site, logFile);
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`GitHub Pages returned HTTP ${response.status} for ${logFile}.`);
  }
  const builds = await response.json();
  if (!Array.isArray(builds) || (builds.length && !versionPattern.test(builds[0]?.version))) {
    throw new Error("GitHub Pages returned an invalid build log.");
  }
  return builds[0]?.version;
}

async function prepare() {
  const builds = readTags();
  const latest = builds[0];
  const commit = git("rev-parse", "HEAD");
  const preview = process.env.BUILD_PREVIEW === "true";
  if (!preview && latest && firstParentContains(commit, latest.commit)) {
    console.log(`Skipping ${commit}: ${latest.version} already covers it.`);
    return;
  }
  if (latest && !firstParentContains(latest.commit, commit)) {
    throw new Error(`Latest published build ${latest.version} is not on this release's mainline.`);
  }
  if (!preview && process.env.SITE_URL && await liveBuild(process.env.SITE_URL) !== latest?.version) {
    throw new Error("The live build is not in sync with GitHub build tags. Retry the last publishing run first.");
  }

  const before = process.env.BUILD_BASE;
  const base = latest?.commit || (before !== commit && /^[a-f0-9]{40}$/.test(before) &&
    firstParentContains(before, commit) ? before : undefined);
  const day = releaseDate();
  if (latest?.version.slice(0, 10) > day) {
    throw new Error("The latest build is dated after today; check the release clock.");
  }
  const previous = builds.find(build => build.version.startsWith(day + "-"));
  const version = `${day}-${(previous ? Number(previous.version.slice(11)) : 0) + 1}`;
  const summary = releaseSummary(base, commit);
  const navPath = path.join(root, navFile);
  const nav = readFileSync(navPath, "utf8");
  if (nav.match(buildMarker)?.[1] !== "unversioned") {
    throw new Error("The release source must have an unversioned navigation script.");
  }
  const log = [{ version, summary }, ...builds.map(({ version, summary }) => ({ version, summary }))];
  writeFileSync(path.join(root, logFile), JSON.stringify(log, null, 2) + "\n");
  writeFileSync(navPath, nav.replace(buildMarker, `var SITE_BUILD = "${version}";`));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\nsummary=${summary}\n`);
  }
  console.log(`Built ${version}: ${summary}`);
}

async function verify(site, version) {
  if (!site || !versionPattern.test(version)) {
    throw new Error("Expected a deployment URL and build version to verify.");
  }
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const current = await liveBuild(site);
      const script = await fetchPublished(site, navFile);
      if (current === version && script.ok && (await script.text()).match(buildMarker)?.[1] === version) {
        console.log(`Verified ${version} on GitHub Pages.`);
        return;
      }
      console.warn(`Attempt ${attempt}: GitHub Pages is not serving ${version} yet.`);
    } catch (error) {
      console.warn(`Attempt ${attempt}: ${error.message}`);
    }
    if (attempt < 12) {
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
  throw new Error(`GitHub Pages did not serve ${version} after deployment.`);
}

async function main() {
  const [action, site, version] = process.argv.slice(2);
  if (action === "prepare") {
    await prepare();
  } else if (action === "verify") {
    await verify(site, version);
  } else {
    throw new Error("Usage: node scripts/site-build.js prepare | verify SITE_URL VERSION");
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
