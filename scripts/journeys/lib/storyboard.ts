// The storyboard and index pages (design 2g): plain HTML with inline CSS and script, no outside files except the
// journey's screenshots and GIFs next to it. Generated from the graph only, so the same graph gives the same bytes.
import type { Graph, GraphNode } from "./graph.ts";

const cardWidth = 264;
const cardHeight = 250;
const gapX = 72;
const gapY = 28;
const pad = 24;

/** Where a journey's files go, relative to its project's folder of storyboards. */
export const files = {
  storyboard: (journey: string) => `${journey}.html`,
  graph: (journey: string) => `${journey}.json`,
  shot: (journey: string, step: string) => `${journey}/${step}.png`,
  /** A frame taken inside a step (`journey.frame()`), the `n`th; a step id has no dot, so no name is taken twice. */
  frame: (journey: string, step: string, n: number) => `${journey}/${step}.${n}.png`,
  gif: (journey: string, path: string) => `${journey}-${path}.gif`,
  index: "index.html",
};

/** What a run was: the commit it was built from, and how many paths each journey has in all (by journey name). */
export interface RunInfo {
  commit: string;
  totals?: Map<string, number>;
}

/** "k of n paths" when the run took only some of a journey's paths (the smoke set), else "". */
export function partOf(g: Graph, run?: RunInfo): string {
  const n = run?.totals?.get(g.journey);
  return n !== undefined && n > g.paths.length ? `${g.paths.length} of ${n} paths` : "";
}

function builtFrom(run?: RunInfo): string {
  return run ? ` Built from <code>${escapeHtml(run.commit)}</code>.` : "";
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** JSON that is safe inside a <script> element, as a JavaScript literal (no `<`, so no `</script>`). */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

const kindLabel: Record<string, string> = { you: "You", service: "Service", check: "Check", outcome: "Outcome", note: "Note" };

const style = `
:root { color-scheme: light dark; --bg: #f6f5f2; --card: #fff; --fg: #1d1d1b; --muted: #6b6a66; --line: #c9c7c0;
  --accent: #2f6fdb; --you: #2f6fdb; --service: #7a4fd6; --check: #1f8a5b; --outcome: #c26a00; --note: #6b6a66; }
@media (prefers-color-scheme: dark) { :root { --bg: #1b1b1a; --card: #262624; --fg: #ecebe7; --muted: #a3a19b;
  --line: #4a4945; --accent: #6b9cf0; } }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.4 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
header { padding: 16px 24px 8px; }
h1 { font-size: 20px; margin: 0 0 8px; }
.paths { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.paths button, .player button { font: inherit; border: 1px solid var(--line); background: var(--card); color: var(--fg);
  border-radius: 6px; padding: 4px 10px; cursor: pointer; }
.paths button[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
.hint { color: var(--muted); font-size: 12px; margin: 6px 0 0; }
.board { position: relative; margin: 8px 0 24px; overflow-x: auto; }
.canvas { position: relative; }
svg { position: absolute; left: 0; top: 0; overflow: visible; }
.edge { fill: none; stroke: var(--line); stroke-width: 2; cursor: pointer; }
.edge-hit { fill: none; stroke: transparent; stroke-width: 14; cursor: pointer; }
.branch { font-size: 12px; fill: var(--muted); cursor: pointer; }
.card { position: absolute; width: ${cardWidth}px; height: ${cardHeight}px; background: var(--card); border: 1px solid var(--line);
  border-radius: 8px; padding: 8px; cursor: pointer; overflow: hidden; }
.card img { width: 100%; aspect-ratio: 1100 / 705; object-fit: cover; object-position: top left; border-radius: 4px;
  border: 1px solid var(--line); display: block; }
.kind { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
.kind.you { color: var(--you); } .kind.service { color: var(--service); } .kind.check { color: var(--check); }
.kind.outcome { color: var(--outcome); } .kind.note { color: var(--note); }
.title { font-weight: 600; } .sub, .checks { color: var(--muted); font-size: 12px; }
.checks { margin: 2px 0 0; padding-left: 16px; }
.dim { opacity: .25; } .on .edge, .edge.on { stroke: var(--accent); }
.player { position: fixed; inset: 0; background: rgb(0 0 0 / .6); display: none; align-items: center; justify-content: center; }
.player.open { display: flex; }
.player .frame { background: var(--card); border-radius: 10px; padding: 12px; width: min(1124px, 96vw); }
.player img { width: 100%; display: block; border-radius: 4px; }
.player .bar { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
.player .caption { flex: 1; }
`;

const script = `
const shot = (id) => encodeURIComponent(data.journey) + "/" + encodeURIComponent(id) + ".png";
let selected = null;
function select(paths) {
  selected = paths;
  for (const el of document.querySelectorAll("[data-paths]")) {
    const on = !paths || el.dataset.paths.split(" ").some((p) => paths.includes(p));
    el.classList.toggle("dim", !on);
    el.classList.toggle("on", Boolean(paths) && on);
  }
  for (const b of document.querySelectorAll(".paths button[data-path]")) {
    b.setAttribute("aria-pressed", String(Boolean(paths) && paths.length === 1 && paths[0] === b.dataset.path));
  }
}
document.addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-paths]");
  const pathButton = ev.target.closest("button[data-path]");
  if (pathButton) return select([pathButton.dataset.path]);
  if (ev.target.closest("button[data-play]")) return play(ev.target.closest("button[data-play]").dataset.play);
  if (ev.target.closest("#all")) return select(null);
  if (el) return select(el.dataset.paths.split(" "));
});
const player = document.querySelector(".player");
let timer = null, steps = [], at = 0;
function show() {
  const n = data.nodes.find((x) => x.id === steps[at]);
  player.querySelector("img").src = shot(n.id);
  player.querySelector(".caption").textContent = (at + 1) + "/" + steps.length + " · " + n.title +
    (n.checks.length ? " (" + n.checks.join("; ") + ")" : "");
}
function play(slug) {
  const p = data.paths.find((x) => x.slug === slug);
  select([slug]);
  steps = p.steps; at = 0; show(); player.classList.add("open");
  clearInterval(timer);
  timer = setInterval(() => { if (at < steps.length - 1) { at++; show(); } else clearInterval(timer); }, 1000);
}
player.addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) { if (ev.target === player) { clearInterval(timer); player.classList.remove("open"); } return; }
  clearInterval(timer);
  if (b.dataset.step === "prev" && at > 0) at--;
  if (b.dataset.step === "next" && at < steps.length - 1) at++;
  if (b.dataset.step === "close") return player.classList.remove("open");
  show();
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { clearInterval(timer); player.classList.remove("open"); } });
`;

function card(journey: string, n: GraphNode): string {
  const x = pad + n.column * (cardWidth + gapX);
  const y = pad + n.row * (cardHeight + gapY);
  const checks = n.checks.length ? `<ul class="checks">${n.checks.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : "";
  const sub = n.sub ? `<div class="sub">${escapeHtml(n.sub)}</div>` : "";
  return `<div class="card" id="step-${escapeHtml(n.id)}" data-paths="${n.paths.join(" ")}" style="left:${x}px;top:${y}px">` +
    `<img src="${escapeHtml(files.shot(journey, n.id))}" alt="${escapeHtml(n.title)}" loading="lazy">` +
    `<div class="kind ${n.kind}">${kindLabel[n.kind]}</div><div class="title">${escapeHtml(n.title)}</div>${sub}${checks}</div>`;
}

/** The clickable storyboard of one journey. */
export function renderStoryboard(g: Graph, run?: RunInfo): string {
  const part = partOf(g, run);
  const pos = new Map(g.nodes.map((n) => [n.id, n]));
  const columns = Math.max(0, ...g.nodes.map((n) => n.column)) + 1;
  const rows = Math.max(0, ...g.nodes.map((n) => n.row)) + 1;
  const width = pad * 2 + columns * cardWidth + (columns - 1) * gapX;
  const height = pad * 2 + rows * cardHeight + (rows - 1) * gapY;
  const edges = g.edges.map((e) => {
    const a = pos.get(e.from)!;
    const b = pos.get(e.to)!;
    const x1 = pad + a.column * (cardWidth + gapX) + cardWidth;
    const y1 = pad + a.row * (cardHeight + gapY) + cardHeight / 2;
    const x2 = pad + b.column * (cardWidth + gapX);
    const y2 = pad + b.row * (cardHeight + gapY) + cardHeight / 2;
    const mid = (x1 + x2) / 2;
    const d = `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`;
    const label = e.branch
      ? `<text class="branch" x="${mid}" y="${(y1 + y2) / 2 - 6}" text-anchor="middle">${escapeHtml(e.branch)}</text>`
      : "";
    return `<g data-paths="${e.paths.join(" ")}"><path class="edge-hit" d="${d}"/><path class="edge" d="${d}"/>${label}</g>`;
  });
  const pathButtons = g.paths.map((p) =>
    `<button data-path="${p.slug}" aria-pressed="false">${escapeHtml(p.name)}</button>` +
    `<button data-play="${p.slug}" title="Play this path">▶</button>` +
    `<a href="${escapeHtml(files.gif(g.journey, p.slug))}">GIF</a>`
  );
  const data = { journey: g.journey, nodes: g.nodes.map(({ id, title, checks }) => ({ id, title, checks })), paths: g.paths };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(g.title)}</title>
<style>${style}</style>
</head>
<body>
<header>
<h1>${escapeHtml(g.title)}</h1>
<div class="paths"><button id="all">All paths</button>${pathButtons.join("")}</div>
<p class="hint">Generated by <code>just journey-run</code>; do not edit.${part ? ` This run took ${part}.` : ""}${builtFrom(run)} Click a step or a branch to follow the paths through it; ▶ plays a path.</p>
</header>
<div class="board"><div class="canvas" style="width:${width}px;height:${height}px">
<svg width="${width}" height="${height}">${edges.join("")}</svg>
${g.nodes.map((n) => card(g.journey, n)).join("\n")}
</div></div>
<div class="player"><div class="frame"><img alt=""><div class="bar"><span class="caption"></span>` +
    `<button data-step="prev">◀</button><button data-step="next">▶</button><button data-step="close">Close</button></div></div></div>
<script>const data = ${scriptJson(data)};${script}</script>
</body>
</html>
`;
}

/** The index of a module's journeys: each storyboard and the GIF of each path. */
export function renderIndex(title: string, graphs: Graph[], run?: RunInfo): string {
  const sorted = [...graphs].sort((a, b) => (a.journey < b.journey ? -1 : 1));
  const items = sorted.map((g) =>
    `<section><h2><a href="${escapeHtml(files.storyboard(g.journey))}">${escapeHtml(g.title)}</a>` +
    `${partOf(g, run) ? ` <span class="sub">(${partOf(g, run)})</span>` : ""}</h2>` +
    `<div class="gifs">${g.paths.map((p) =>
      `<figure><img src="${escapeHtml(files.gif(g.journey, p.slug))}" alt="${escapeHtml(p.name)}" loading="lazy">` +
      `<figcaption>${escapeHtml(p.name)}</figcaption></figure>`
    ).join("")}</div></section>`
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${style}
main { padding: 0 24px 24px; } h2 { font-size: 16px; } .gifs { display: flex; flex-wrap: wrap; gap: 16px; }
figure { margin: 0; width: 360px; } figure img { width: 100%; border: 1px solid var(--line); border-radius: 6px; }
figcaption { color: var(--muted); font-size: 12px; }</style>
</head>
<body>
<header><h1>${escapeHtml(title)}</h1><p class="hint">Generated by <code>just journey-run</code>; do not edit.${builtFrom(run)}</p></header>
<main>
${items.join("\n")}
</main>
</body>
</html>
`;
}

/** The top page of a run: each project's index, and the paths that failed (their screenshots are in failures/). */
export function renderTopIndex(projects: { name: string; journeys: number }[], run: RunInfo, failed: string[] = []): string {
  const items = projects.map((p) => `<li><a href="${escapeHtml(p.name)}/index.html">${escapeHtml(p.name)}</a> (${p.journeys} journey${p.journeys === 1 ? "" : "s"})</li>`);
  const failures = failed.length
    ? `<h2>Failed paths</h2><p class="hint">No storyboard for their journeys; see the failure screenshots.</p><ul>${failed.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Journey storyboards</title>
<style>${style}
main { padding: 0 24px 24px; } h2 { font-size: 16px; }</style>
</head>
<body>
<header><h1>Journey storyboards</h1><p class="hint">Generated by <code>just journey-run</code>.${builtFrom(run)}</p></header>
<main>
<ul>${items.join("")}</ul>
${failures}
</main>
</body>
</html>
`;
}
