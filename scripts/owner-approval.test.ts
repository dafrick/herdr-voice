// The owner-approval workflows' scripts (enforce-owner-approval design 1 and 2). Their logic is inline in
// .github/workflows/owner-approval.yml and owner-approval-rerun.yml, so that the decision job checks out nothing;
// these tests take each step's `run:` from the workflow as it is and run it, as the runner would, against a
// loopback fake of the GitHub API. They never reach the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { makeTree } from "./lib/fixture.ts";
import { get, parseYaml } from "./lib/yaml.ts";

const repoDir = new URL("..", import.meta.url).pathname;
const repo = "octo/project";
const pr = 7;
const head = "1".repeat(40);
const base = "2".repeat(40);
const older = "3".repeat(40);
const token = "test-token";
const branch = "feature";

/** The one `run:` of `job` in `workflow`, as the runner would run it. */
function stepRun(workflow: string, job: string): string {
  const doc = parseYaml(readFileSync(join(repoDir, ".github/workflows", workflow), "utf8"));
  const steps = get(get(get(doc, "jobs"), job), "steps");
  assert.equal(steps?.kind, "seq");
  const runs = steps.kind === "seq" ? steps.items.map((s) => get(s, "run")).filter((r) => r !== undefined) : [];
  assert.equal(runs.length, 1, `${workflow} job ${job} has one run step`);
  const run = runs[0];
  assert.equal(run?.kind, "scalar");
  return run.kind === "scalar" ? run.value : "";
}

const ownerCodeowners = `# A comment
/gallery/ @dafrick
/.github/ @dafrick
/modules/**/supply-chain/ @dafrick
/deny.toml @dafrick
docs/*.md @someone-else
/docs/owned/ @dafrick
/docs/owned/free.md
`;

interface Review {
  user: string;
  state: string;
  commit_id: string;
}

interface Run {
  id: number;
  status: string;
  head_branch?: string;
  head_repository?: { full_name: string };
}

interface Fake {
  codeowners?: string | null;
  files?: { filename: string; previous_filename?: string }[];
  changedFiles?: number;
  liveHead?: string;
  reviews?: Review[];
  pageSize?: number;
  runs?: Run[];
  rerunStatus?: number;
  /** How many times a run reports `in_progress` when read on its own before it reports `completed`. */
  busyPolls?: number;
}

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
}

/** A loopback GitHub API with one pull request; pages lists by `pageSize` with `Link` headers, as GitHub does. */
async function fakeApi(fake: Fake): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  let polls = 0;
  const pageSize = fake.pageSize ?? 100;
  let origin = "";
  const json = (res: ServerResponse, status: number, body: unknown, link?: string) => {
    res.writeHead(status, { "content-type": "application/json", ...(link ? { link } : {}) });
    res.end(JSON.stringify(body));
  };
  const paged = (req: IncomingMessage, res: ServerResponse, items: unknown[]) => {
    const url = new URL(req.url ?? "/", origin);
    const page = Number(url.searchParams.get("page") ?? "1");
    const slice = items.slice((page - 1) * pageSize, page * pageSize);
    let link: string | undefined;
    if (page * pageSize < items.length) {
      url.searchParams.set("page", String(page + 1));
      link = `<${url.toString()}>; rel="next"`;
    }
    json(res, 200, slice, link);
  };
  const s = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
    const path = new URL(req.url ?? "/", origin).pathname;
    const prefix = `/repos/${repo}`;
    if (req.method === "GET" && path === `${prefix}/contents/.github/CODEOWNERS`) {
      if (fake.codeowners === null) return json(res, 404, { message: "Not Found" });
      return json(res, 200, { encoding: "base64", content: Buffer.from(fake.codeowners ?? ownerCodeowners).toString("base64") });
    }
    if (req.method === "GET" && path === `${prefix}/pulls/${pr}`) {
      const files = fake.files ?? [];
      return json(res, 200, { number: pr, head: { sha: fake.liveHead ?? head }, changed_files: fake.changedFiles ?? files.length });
    }
    if (req.method === "GET" && path === `${prefix}/pulls/${pr}/files`) return paged(req, res, fake.files ?? []);
    if (req.method === "GET" && path === `${prefix}/pulls/${pr}/reviews`) {
      const reviews = (fake.reviews ?? []).map((r, i) => ({ id: i + 1, user: { login: r.user }, state: r.state, commit_id: r.commit_id }));
      return paged(req, res, reviews);
    }
    if (req.method === "GET" && path === `${prefix}/actions/workflows/owner-approval.yml/runs`) {
      const runs = (fake.runs ?? []).map((r) => ({ head_branch: branch, head_repository: { full_name: repo }, ...r }));
      return json(res, 200, { workflow_runs: runs });
    }
    const one = path.match(new RegExp(`^${prefix}/actions/runs/(\\d+)$`));
    if (req.method === "GET" && one) {
      polls++;
      return json(res, 200, { id: Number(one[1]), status: polls > (fake.busyPolls ?? 0) ? "completed" : "in_progress" });
    }
    const rerun = path.match(new RegExp(`^${prefix}/actions/runs/(\\d+)/rerun$`));
    if (req.method === "POST" && rerun) {
      req.resume();
      return json(res, fake.rerunStatus ?? 201, {});
    }
    json(res, 404, { message: "Not Found" });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  return { url: origin, seen, close: () => new Promise((r) => s.close(() => r())) };
}

/** Runs a workflow step's script as the runner does (bash -eo pipefail), with the runner's variables. */
async function runStep(script: string, api: string, event: unknown, extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string }> {
  const dir = makeTree({ "event.json": JSON.stringify(event), "summary.md": "" });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    GH_TOKEN: token,
    GITHUB_API_URL: api,
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: base,
    GITHUB_EVENT_PATH: join(dir, "event.json"),
    GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    ...extraEnv,
  };
  const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], { env, cwd: dir });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise<number>((r) => child.on("close", (c) => r(c ?? 1)));
  return { code, out: out + readFileSync(join(dir, "summary.md"), "utf8") };
}

const decisionEvent = { pull_request: { number: pr, head: { sha: head }, base: { sha: base, ref: "main" } } };

async function decide(fake: Fake): Promise<{ code: number; out: string; seen: Seen[] }> {
  const api = await fakeApi(fake);
  try {
    const r = await runStep(stepRun("owner-approval.yml", "owner-approval"), api.url, decisionEvent);
    return { ...r, seen: api.seen };
  } finally {
    await api.close();
  }
}

const approved = (commit = head): Review => ({ user: "dafrick", state: "APPROVED", commit_id: commit });

test("a pull request that touches no owned path passes without reading reviews", async () => {
  const r = await decide({ files: [{ filename: "modules/earful/src/main.rs" }, { filename: "docs/notes.md" }, { filename: "gallery.md" }] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /touches no path @dafrick owns/);
  assert.ok(!r.seen.some((s) => s.url.includes("/reviews")));
});

test("CODEOWNERS is read from the commit the workflow runs from, with the job's token", async () => {
  const r = await decide({ files: [{ filename: "README.md" }] });
  assert.equal(r.code, 0, r.out);
  const read = r.seen.find((s) => s.url.includes("/contents/.github/CODEOWNERS"));
  assert.ok(read?.url.includes(`ref=${base}`), JSON.stringify(r.seen));
  assert.ok(r.seen.every((s) => s.auth === `Bearer ${token}`));
});

test("an owned path without the owner's review fails and names the files", async () => {
  const r = await decide({ files: [{ filename: ".github/workflows/ci.yml" }, { filename: "README.md" }, { filename: "deny.toml" }] });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /needs @dafrick's approval on the latest commit/);
  assert.match(r.out, /\.github\/workflows\/ci\.yml/);
  assert.match(r.out, /deny\.toml/);
  assert.doesNotMatch(r.out, /README\.md/);
});

test("the owner's approval of the current head passes", async () => {
  const r = await decide({ files: [{ filename: "gallery/herdr-voice/mod.json" }], reviews: [approved()] });
  assert.equal(r.code, 0, r.out);
});

test("an approval of an older commit does not count", async () => {
  const r = await decide({ files: [{ filename: "gallery/x" }], reviews: [approved(older)] });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /needs @dafrick's approval on the latest commit/);
});

test("the owner's latest deciding review counts; comments do not change it", async () => {
  const files = [{ filename: ".github/CODEOWNERS" }];
  const changes = { user: "dafrick", state: "CHANGES_REQUESTED", commit_id: head };
  const comment = { user: "dafrick", state: "COMMENTED", commit_id: head };
  const dismissed = { user: "dafrick", state: "DISMISSED", commit_id: head };
  assert.equal((await decide({ files, reviews: [approved(), changes] })).code, 1);
  assert.equal((await decide({ files, reviews: [changes, approved()] })).code, 0);
  assert.equal((await decide({ files, reviews: [approved(), comment] })).code, 0);
  assert.equal((await decide({ files, reviews: [approved(), dismissed] })).code, 1);
  assert.equal((await decide({ files, reviews: [comment] })).code, 1);
});

test("someone else's approval does not count", async () => {
  const r = await decide({ files: [{ filename: ".github/CODEOWNERS" }], reviews: [{ user: "dafrick-agent", state: "APPROVED", commit_id: head }] });
  assert.equal(r.code, 1, r.out);
});

test("a rename out of an owned path counts as touching it", async () => {
  const r = await decide({ files: [{ filename: "elsewhere/vet.ts", previous_filename: ".github/workflows/ci.yml" }] });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\.github\/workflows\/ci\.yml/);
});

test("changed files and reviews are read on every page", async () => {
  const files = [...Array.from({ length: 5 }, (_, i) => ({ filename: `src/f${i}.rs` })), { filename: "modules/earful/supply-chain/audits.toml" }];
  const reviews = [{ user: "dafrick", state: "CHANGES_REQUESTED", commit_id: head }, { user: "x", state: "COMMENTED", commit_id: head }, approved()];
  const failing = await decide({ files, pageSize: 2 });
  assert.equal(failing.code, 1, failing.out);
  assert.match(failing.out, /modules\/earful\/supply-chain\/audits\.toml/);
  assert.equal((await decide({ files, reviews, pageSize: 2 })).code, 0);
  assert.equal((await decide({ files, reviews: reviews.slice(0, 2).concat([approved()]).reverse(), pageSize: 2 })).code, 1);
});

test("fewer listed files than the pull request has fails closed", async () => {
  const r = await decide({ files: [{ filename: "README.md" }], changedFiles: 4000 });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /4000/);
});

test("a newer head than the event's fails and leaves the decision to the newer run", async () => {
  const r = await decide({ files: [{ filename: "README.md" }], liveHead: older });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /newer commit/);
});

test("a missing CODEOWNERS fails closed", async () => {
  const r = await decide({ codeowners: null, files: [{ filename: "README.md" }] });
  assert.equal(r.code, 1, r.out);
});

test("file names are printed escaped, so a name cannot start a workflow command", async () => {
  const r = await decide({ files: [{ filename: ".github/a\n::warning::fake\r%0A" }] });
  assert.equal(r.code, 1, r.out);
  assert.ok(!r.out.split("\n").some((l) => l.startsWith("::")), r.out);
  assert.ok(r.out.includes(String.raw`.github/a\n::warning::fake\r%0A`), r.out);
});

test("CODEOWNERS patterns match as GitHub matches them", async () => {
  const owned = async (filename: string, codeowners = ownerCodeowners) => (await decide({ codeowners, files: [{ filename }] })).code === 1;
  // A trailing slash: everything under that folder, at any depth; the leading slash anchors it at the root.
  assert.equal(await owned("gallery/a/b/c.png"), true);
  assert.equal(await owned("docs/gallery/a.png"), false);
  assert.equal(await owned(".github/x"), true);
  assert.equal(await owned(".githubx/y"), false);
  // `**` stands for any number of folders, none included.
  assert.equal(await owned("modules/earful/supply-chain/audits.toml"), true);
  assert.equal(await owned("modules/supply-chain/audits.toml"), true);
  assert.equal(await owned("modules/a/b/supply-chain/c"), true);
  assert.equal(await owned("openspec/changes/x/specs/repo/supply-chain/spec.md"), false);
  // A plain file path.
  assert.equal(await owned("deny.toml"), true);
  assert.equal(await owned("modules/earful/deny.toml"), false);
  assert.equal(await owned("deny.toml.bak"), false);
  // The last matching line decides, as on GitHub: a later line with no owner takes the file back.
  assert.equal(await owned("docs/owned/a.md"), true);
  assert.equal(await owned("docs/owned/free.md"), false);
  // An unanchored pattern matches at any depth; `*` stays within one folder.
  assert.equal(await owned("a/b.lock", "*.lock @dafrick\n"), true);
  assert.equal(await owned("x/docs/y.md", "docs/* @dafrick\n"), false);
  assert.equal(await owned("docs/y.md", "docs/* @dafrick\n"), true);
  assert.equal(await owned("docs/y/z.md", "docs/* @dafrick\n"), false);
  assert.equal(await owned("a/build/x", "build/ @dafrick\n"), true);
  // The owner's handle in any case, among other owners.
  assert.equal(await owned("x.txt", "x.txt @someone @DaFrick\n"), true);
});

const reviewEvent = { pull_request: { number: pr, head: { sha: head, ref: branch, repo: { full_name: repo } } }, review: { state: "approved" } };

/** The re-run step; it polls without pausing, at most `polls` times, so no test waits on a clock. */
async function rerun(fake: Fake, polls = "5") {
  const api = await fakeApi(fake);
  try {
    const r = await runStep(stepRun("owner-approval-rerun.yml", "owner-approval-rerun"), api.url, reviewEvent, {
      OWNER_APPROVAL_POLL_SECONDS: "0",
      OWNER_APPROVAL_POLLS: polls,
    });
    return { ...r, seen: api.seen };
  } finally {
    await api.close();
  }
}

const posts = (seen: Seen[]) => seen.filter((s) => s.method === "POST").map((s) => s.url);

test("a review re-runs the latest owner-approval run of the head commit", async () => {
  const r = await rerun({ runs: [{ id: 42, status: "completed" }, { id: 41, status: "completed" }] });
  assert.equal(r.code, 0, r.out);
  const list = r.seen.find((s) => s.url.includes("/actions/workflows/owner-approval.yml/runs"));
  assert.ok(list?.url.includes(`head_sha=${head}`) && list.url.includes("event=pull_request_target"), list?.url);
  assert.ok(list?.url.includes("per_page=100"), list?.url);
  assert.deepEqual(posts(r.seen), [`/repos/${repo}/actions/runs/42/rerun`]);
});

test("of two pull requests with the same head commit, the run of this one's branch and repository is re-run", async () => {
  const r = await rerun({
    runs: [
      { id: 44, status: "completed", head_repository: { full_name: "someone/fork" } },
      { id: 43, status: "completed", head_branch: "other" },
      { id: 42, status: "completed" },
    ],
  });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(posts(r.seen), [`/repos/${repo}/actions/runs/42/rerun`]);
});

test("a review with no run to re-run, or a refused re-run, fails and says what to do", async () => {
  const none = await rerun({ runs: [{ id: 43, status: "completed", head_branch: "other" }] });
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, /no owner-approval run/);
  assert.deepEqual(posts(none.seen), []);
  const refused = await rerun({ runs: [{ id: 42, status: "completed" }], rerunStatus: 403 });
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /re-run .*owner-approval.* by hand/);
});

test("a review while the run is still going waits for it to end, then re-runs it", async () => {
  const r = await rerun({ runs: [{ id: 42, status: "in_progress" }], busyPolls: 2 });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.seen.filter((s) => s.method === "GET" && s.url === `/repos/${repo}/actions/runs/42`).length, 3);
  assert.deepEqual(posts(r.seen), [`/repos/${repo}/actions/runs/42/rerun`]);
});

test("a run that does not end within the polls is not re-run, and the job says to re-run it by hand", async () => {
  const r = await rerun({ runs: [{ id: 42, status: "queued" }], busyPolls: 100 }, "3");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /still running/);
  assert.match(r.out, /by hand/);
  assert.equal(r.seen.filter((s) => s.method === "GET" && s.url === `/repos/${repo}/actions/runs/42`).length, 3);
  assert.deepEqual(posts(r.seen), []);
});
