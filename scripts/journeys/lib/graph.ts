// The journey graph (ADR 0021, design 2g): each test of a journey is one path of described steps; the paths are
// merged by step id into one graph, so steps they share appear once and a step reached by different branches is one
// node with several incoming edges. Pure and deterministic: the same paths give the same graph in any order.

/** Who acts or what a step is: the person, the service, a check of what is shown, an outcome, or a note. */
export type StepKind = "you" | "service" | "check" | "outcome" | "note";
export const stepKinds: StepKind[] = ["you", "service", "check", "outcome", "note"];

/** One step as a test recorded it. `branch` names the choice that led here; `checks` what the step asserted. */
export interface StepRecord {
  id: string;
  kind: StepKind;
  title: string;
  sub?: string;
  branch?: string;
  checks: string[];
  /** Animated pictures only, not part of the graph: how long the step's screenshot shows, in ms. */
  hold?: number;
  /** Animated pictures only: a mouse pointer drawn there in the step's screenshot, in screenshot pixels. */
  pointer?: [number, number];
  /** Animated pictures only: the frames taken inside the step (`journey.frame()`), shown before its screenshot. */
  frames?: FrameRecord[];
}

/**
 * A frame taken inside a step: its caption (default the step's title), how long it shows, in ms, and where a mouse
 * pointer is drawn on it, in screenshot pixels.
 */
export interface FrameRecord {
  caption?: string;
  hold?: number;
  pointer?: [number, number];
}

/** One test of a journey: a path through it. */
export interface PathRecord {
  name: string;
  steps: StepRecord[];
}

export interface GraphNode {
  id: string;
  kind: StepKind;
  title: string;
  sub?: string;
  checks: string[];
  /** Left to right: the longest way in from a first step. */
  column: number;
  /** Top to bottom within the column, by first appearance in the sorted paths. */
  row: number;
  /** Slugs of the paths through this step. */
  paths: string[];
}

export interface GraphEdge {
  from: string;
  to: string;
  branch?: string;
  paths: string[];
}

export interface GraphPath {
  name: string;
  slug: string;
  steps: string[];
}

export interface Graph {
  journey: string;
  title: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  paths: GraphPath[];
}

/** A file-name-safe form of a name: lower case ASCII letters and digits joined by single dashes. */
export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The first field in which two records of the same step differ, or null. */
function difference(a: StepRecord, b: StepRecord): string | null {
  if (a.kind !== b.kind) return "kind";
  if (a.title !== b.title) return "title";
  if ((a.sub ?? "") !== (b.sub ?? "")) return "sub";
  if (!sameList(a.checks, b.checks)) return "checks";
  return null;
}

/** Merges the paths of one journey into its graph; throws when two paths disagree about a step or an edge. */
export function mergeGraph(journey: string, title: string, input: PathRecord[]): Graph {
  const paths = [...input].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const slugs = new Map<string, string>();
  for (const p of paths) {
    const s = slug(p.name);
    const other = slugs.get(s);
    if (other !== undefined) throw new Error(`paths "${other}" and "${p.name}" get the same file name "${s}"; rename one`);
    slugs.set(s, p.name);
  }

  const nodes = new Map<string, GraphNode & { from: string }>();
  const order: string[] = [];
  const edges = new Map<string, GraphEdge & { from_path: string }>();
  for (const p of paths) {
    const s = slug(p.name);
    const seen = new Set<string>();
    p.steps.forEach((st, i) => {
      if (seen.has(st.id)) throw new Error(`step "${st.id}" comes twice in path "${p.name}"; give each step its own id`);
      seen.add(st.id);
      const known = nodes.get(st.id);
      if (known) {
        const first = paths.find((q) => slug(q.name) === known.from)!;
        const field = difference(first.steps.find((x) => x.id === st.id)!, st);
        if (field) throw new Error(`step "${st.id}" differs between paths "${first.name}" and "${p.name}": ${field}`);
        known.paths.push(s);
      } else {
        const node: GraphNode & { from: string } = {
          id: st.id, kind: st.kind, title: st.title, checks: [...st.checks], column: 0, row: 0, paths: [s], from: s,
        };
        if (st.sub !== undefined) node.sub = st.sub;
        nodes.set(st.id, node);
        order.push(st.id);
      }
      if (i === 0) return;
      const from = p.steps[i - 1].id;
      const key = `${from}\u0000${st.id}`;
      const edge = edges.get(key);
      if (edge) {
        if ((edge.branch ?? "") !== (st.branch ?? "")) {
          throw new Error(`the way from "${from}" to "${st.id}" differs between paths "${slugs.get(edge.from_path)}" and "${p.name}": branch`);
        }
        edge.paths.push(s);
      } else {
        const e: GraphEdge & { from_path: string } = { from, to: st.id, paths: [s], from_path: s };
        if (st.branch !== undefined) e.branch = st.branch;
        edges.set(key, e);
      }
    });
  }

  // Columns: the longest way in. Paths have no repeated step, but together they could form a cycle; stop then.
  const column = new Map(order.map((id) => [id, 0]));
  for (let round = 0, changed = true; changed; round++) {
    if (round > order.length) throw new Error(`journey "${journey}" has a cycle: its paths take some steps in different orders`);
    changed = false;
    for (const e of edges.values()) {
      const c = column.get(e.from)! + 1;
      if (c > column.get(e.to)!) {
        column.set(e.to, c);
        changed = true;
      }
    }
  }
  const rows = new Map<number, number>();
  for (const id of order) {
    const n = nodes.get(id)!;
    n.column = column.get(id)!;
    n.row = rows.get(n.column) ?? 0;
    rows.set(n.column, n.row + 1);
  }

  const index = new Map(order.map((id, i) => [id, i]));
  const sortedNodes = [...order].sort((a, b) => {
    const na = nodes.get(a)!;
    const nb = nodes.get(b)!;
    return na.column - nb.column || na.row - nb.row;
  });
  return {
    journey,
    title,
    nodes: sortedNodes.map((id) => {
      const { from: _from, ...n } = nodes.get(id)!;
      return n;
    }),
    edges: [...edges.values()]
      .sort((a, b) => index.get(a.from)! - index.get(b.from)! || index.get(a.to)! - index.get(b.to)!)
      .map(({ from_path: _p, ...e }) => e),
    paths: paths.map((p) => ({ name: p.name, slug: slug(p.name), steps: p.steps.map((st) => st.id) })),
  };
}
