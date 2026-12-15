// A reader for the block-style YAML subset our workflow files use, so `actions-check` needs no npm package
// (design 2c). It knows block mappings, block sequences, plain, quoted and block (`|`, `>`) scalars, and
// comments. Flow collections (`[a, b]`, `{a: b}`) are kept as their source text; anchors, aliases, tags and
// several documents are not supported, and `unsupported()` reports where they appear so the check can refuse
// them instead of reading the file wrongly.

export interface Scalar {
  kind: "scalar";
  /** The value, unquoted; for a block scalar, its lines joined with `\n`. */
  value: string;
  line: number;
  /** The comment after the value on the same line, without `#`, if any. */
  comment?: string;
  /** True when the source was a flow collection (`[...]` or `{...}`), kept as text. */
  flow?: boolean;
}

export interface Entry {
  key: string;
  line: number;
  value: Node;
}

export interface MapNode {
  kind: "map";
  entries: Entry[];
  line: number;
}

export interface SeqNode {
  kind: "seq";
  items: Node[];
  line: number;
}

export type Node = Scalar | MapNode | SeqNode;

/** A line of the file: its 1-based number, indent and the text after the indent. */
interface Line {
  n: number;
  indent: number;
  text: string;
}

export class YamlError extends Error {
  line: number;
  constructor(line: number, message: string) {
    super(message);
    this.line = line;
  }
}

const keyPattern = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"{[\]&*!|>%@`-][^#]*?|-[^\s#][^#]*?)\s*:(?:\s+|$)/;

/** Splits `text` into its value and a trailing ` # comment` that is outside quotes. */
function splitComment(text: string): { value: string; comment?: string } {
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if ((c === '"' || c === "'") && (i === 0 || /\s/.test(text[i - 1]))) {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      return { value: text.slice(0, i).trimEnd(), comment: text.slice(i + 1).trim() };
    }
  }
  return { value: text.trimEnd() };
}

function unquote(raw: string, line: number): string {
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) throw new YamlError(line, "unterminated double-quoted string");
    try {
      return JSON.parse(raw.replace(/\\\//g, "/"));
    } catch {
      throw new YamlError(line, `unsupported escape in ${raw}; use only JSON escapes (\\n, \\", \\\\, \\uXXXX)`);
    }
  }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) throw new YamlError(line, "unterminated single-quoted string");
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

class Reader {
  lines: Line[];
  raw: string[];
  pos = 0;

  constructor(source: string) {
    this.raw = source.split("\n");
    this.lines = [];
    this.raw.forEach((text, i) => {
      if (/^\s*(#.*)?$/.test(text)) return;
      if (/^\t/.test(text)) throw new YamlError(i + 1, "indents with a tab; YAML needs spaces");
      const indent = text.length - text.trimStart().length;
      this.lines.push({ n: i + 1, indent, text: text.trim() });
    });
  }

  peek(): Line | undefined {
    return this.lines[this.pos];
  }

  /** Reads the block that starts at the next line, whose indent must be `indent`. */
  block(indent: number): Node {
    const first = this.peek();
    if (!first) return { kind: "scalar", value: "", line: this.raw.length };
    if (first.text === "-" || first.text.startsWith("- ")) return this.seq(indent);
    if (keyPattern.test(first.text)) return this.map(indent);
    this.pos++;
    return this.scalar(first.text, first.n);
  }

  map(indent: number): MapNode {
    const node: MapNode = { kind: "map", entries: [], line: this.peek()?.n ?? 0 };
    for (let line = this.peek(); line && line.indent === indent; line = this.peek()) {
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const m = line.text.match(keyPattern);
      if (!m) throw new YamlError(line.n, `expected \`key: value\`, found \`${line.text}\``);
      const key = unquote(m[1], line.n);
      const rest = line.text.slice(m[0].length);
      this.pos++;
      node.entries.push({ key, line: line.n, value: this.value(rest, line, indent) });
    }
    return node;
  }

  seq(indent: number): SeqNode {
    const node: SeqNode = { kind: "seq", items: [], line: this.peek()?.n ?? 0 };
    for (let line = this.peek(); line && line.indent === indent; line = this.peek()) {
      if (line.text !== "-" && !line.text.startsWith("- ")) break;
      const content = line.text.slice(1).trimStart();
      if (content === "" || content.startsWith("#")) {
        this.pos++;
        const next = this.peek();
        node.items.push(next && next.indent > indent ? this.block(next.indent) : { kind: "scalar", value: "", line: line.n });
        continue;
      }
      // Read `- content` as if `content` started a block on its own line, indented to where it starts.
      const inner = indent + (line.text.length - content.length);
      this.lines[this.pos] = { n: line.n, indent: inner, text: content };
      node.items.push(this.block(inner));
    }
    return node;
  }

  /** The value of a `key:` whose line is `line` and whose text after the colon is `rest`. */
  value(rest: string, line: Line, indent: number): Node {
    const { value, comment } = splitComment(rest);
    if (/^[|>]/.test(value)) return this.blockScalar(line, indent, comment);
    if (value !== "") return this.scalar(rest, line.n);
    const next = this.peek();
    if (next && next.indent > indent) return this.block(next.indent);
    // A sequence may sit at the same indent as its key.
    if (next && next.indent === indent && (next.text === "-" || next.text.startsWith("- "))) return this.seq(indent);
    return { kind: "scalar", value: "", line: line.n, comment };
  }

  scalar(text: string, n: number): Scalar {
    const { value, comment } = splitComment(text);
    const flow = value.startsWith("[") || value.startsWith("{");
    return { kind: "scalar", value: flow ? value : unquote(value, n), line: n, comment, flow: flow || undefined };
  }

  /** A `|` or `>` scalar: every raw line after `line` that is blank or indented past `indent`. */
  blockScalar(line: Line, indent: number, comment?: string): Scalar {
    const body: string[] = [];
    let i = line.n; // index in raw of the line after `line`
    while (i < this.raw.length) {
      const text = this.raw[i];
      const ind = text.length - text.trimStart().length;
      if (text.trim() !== "" && ind <= indent) break;
      body.push(text);
      i++;
    }
    while (body.length && body[body.length - 1].trim() === "") body.pop();
    const cut = Math.min(...body.filter((t) => t.trim() !== "").map((t) => t.length - t.trimStart().length));
    while (this.peek() && (this.peek() as Line).n <= line.n + body.length) this.pos++;
    return { kind: "scalar", value: body.map((t) => t.slice(cut)).join("\n"), line: line.n, comment };
  }
}

/** Parses a YAML document in the supported subset; throws `YamlError` with the line of the first problem. */
export function parseYaml(source: string): Node {
  const reader = new Reader(source.replace(/\r\n/g, "\n"));
  const first = reader.peek();
  const node = reader.block(first ? first.indent : 0);
  const extra = reader.peek();
  if (extra) throw new YamlError(extra.n, `unexpected indentation at \`${extra.text}\``);
  return node;
}

/** Lines that use YAML features this reader does not support, with what each is. */
export function unsupported(source: string): { line: number; what: string }[] {
  const out: { line: number; what: string }[] = [];
  let blockIndent = -1;
  source.split("\n").forEach((text, i) => {
    const indent = text.length - text.trimStart().length;
    if (blockIndent >= 0) {
      if (text.trim() === "" || indent > blockIndent) return;
      blockIndent = -1;
    }
    const { value } = splitComment(text.trim());
    if (/^---|^\.\.\.$/.test(value) && i > 0) out.push({ line: i + 1, what: "a second YAML document" });
    if (/(^|[\s:-])&[\w-]+/.test(value.replace(/"[^"]*"|'[^']*'/g, ""))) out.push({ line: i + 1, what: "an anchor" });
    if (/(^|:\s|-\s)\*[\w-]+/.test(value.replace(/"[^"]*"|'[^']*'/g, ""))) out.push({ line: i + 1, what: "an alias" });
    if (/(^|-\s)<<\s*:/.test(value)) out.push({ line: i + 1, what: "a merge key" });
    if (/(^|:\s|-\s)!/.test(value.replace(/"[^"]*"|'[^']*'/g, ""))) out.push({ line: i + 1, what: "a tag" });
    if (/:\s*[|>][-+0-9]*$/.test(value) || /^-\s+[|>][-+0-9]*$/.test(value)) blockIndent = indent;
  });
  return out;
}

/** The value under `key` in a mapping, or undefined. */
export function get(node: Node | undefined, key: string): Node | undefined {
  if (!node || node.kind !== "map") return undefined;
  return node.entries.find((e) => e.key === key)?.value;
}
