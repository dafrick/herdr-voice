// The smoke set's coverage check, `journey.smoke-coverage` (ADR 0021, storyboards-as-artifacts design 3): the paths
// tagged `@smoke` must together make every protocol call the mod's code names and receive every event it handles,
// counting only the mod's own connection (its `hello` names the mod's client) and calls that reached a handler.
//
// What must be covered is read from the mod's source: the method and event names that appear as string literals in
// `mod/` outside the generated `lib/protocol.js`. A name built at runtime would drop out of that set unseen, so the
// derivation refuses one (`requiredSet`): every `call(` must name its method as a literal or be a whole forwarder,
// `(method, params) => x.call(method, params)` or a `call(method, params)` method that returns `x.call(method,
// params)`; a forwarder must stay named `call` (stored as `call`, or passed where every definition of the callee
// names that parameter `call`), so the calls made through it are checked the same way; `call` or `.call` used other
// than by calling it is refused (bound, applied, destructured, copied or passed on), unless it stays named `call`: a
// parameter, an argument to such a parameter, or a copy into another `call`; `["call"]` is refused; every
// `.on(` must name its event as `EVENT["…"]` or a literal; `EVENT[` must be indexed with a literal; and no template,
// concatenation or `[…].join` may build a name from a method's namespace (`` `models.${x}` ``, `"models." + x`).
// The mod has no such name today, which the test on the real mod confirms.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Problem } from "../../lib/repo.ts";

/** A piece of JavaScript source: a string or template literal (its text), or code with literals left out. */
interface Token {
  kind: "string" | "template" | "code";
  text: string;
  /** For a template: true when it has `${…}`. */
  dynamic?: boolean;
  line: number;
}

/** Splits JavaScript into code, string literals and templates, dropping comments. Regex literals stay code. */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let code = "";
  let line = 1;
  let codeLine = 1;
  const flush = () => {
    if (code) out.push({ kind: "code", text: code, line: codeLine });
    code = "";
  };
  // The last code character that is not a space: a `/` after one of these starts a regex, not a division.
  const regexAfter = (c: string | undefined) => c === undefined || "=(,:[!&|?{};+-*%<>~^".includes(c) || /\breturn\s*$/.test(code);
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") line++;
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      const lines = (src.slice(i, stop).match(/\n/g) ?? []).length;
      // Its line breaks stay in the code, so lines counted within it stay right.
      line += lines;
      code += "\n".repeat(lines);
      i = stop;
      continue;
    }
    if (c === "/" && regexAfter(code.trimEnd().at(-1))) {
      // A regex literal: up to the closing `/` outside a class, then its flags.
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) break;
        j++;
      }
      j++;
      while (/[a-z]/i.test(src[j] ?? "")) j++;
      code += " /re/ ";
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      flush();
      let j = i + 1;
      let text = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") {
          text += src[j + 1];
          j += 2;
          continue;
        }
        text += src[j++];
      }
      out.push({ kind: "string", text, line });
      i = j + 1;
      codeLine = line;
      continue;
    }
    if (c === "`") {
      flush();
      let j = i + 1;
      let text = "";
      let dynamic = false;
      const start = line;
      while (j < src.length && src[j] !== "`") {
        if (src[j] === "\\") {
          text += src[j + 1];
          j += 2;
          continue;
        }
        if (src[j] === "$" && src[j + 1] === "{") {
          // The expression inside is code; its own literals are rare in the mod and skipped with it.
          dynamic = true;
          let depth = 1;
          j += 2;
          while (j < src.length && depth > 0) {
            if (src[j] === "{") depth++;
            if (src[j] === "}") depth--;
            if (src[j] === "\n") line++;
            j++;
          }
          text += "${}";
          continue;
        }
        if (src[j] === "\n") line++;
        text += src[j++];
      }
      out.push({ kind: "template", text, dynamic, line: start });
      i = j + 1;
      codeLine = line;
      continue;
    }
    if (!code) codeLine = line;
    code += c;
    i++;
  }
  flush();
  return out;
}

/** The method names and event names of the protocol, read from the mod's generated `lib/protocol.js`. */
export function protocolNames(protocolJs: string): { methods: string[]; events: string[] } {
  const block = (name: string) => {
    const m = protocolJs.match(new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\n\\};`));
    if (!m) throw new Error(`lib/protocol.js has no ${name}; run \`just mod-protocol-gen\``);
    return [...m[1].matchAll(/^\s*"([^"]+)":/gm)].map((x) => x[1]);
  };
  return { methods: block("METHODS"), events: block("EVENT_TOPICS") };
}

/** The mod's client name, as its `hello` gives it: `CLIENT_NAME` in `lib/earful.js`. */
export function clientName(modDir: string): string {
  const file = join(modDir, "lib/earful.js");
  const m = existsSync(file) ? readFileSync(file, "utf8").match(/export const CLIENT_NAME = "([^"]+)"/) : null;
  if (!m) throw new Error(`${file}: no \`export const CLIENT_NAME = "…"\`; the coverage check needs the mod's client name`);
  return m[1];
}

function jsFiles(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? jsFiles(dir, r) : e.name.endsWith(".js") ? [r] : [];
  });
}

/** What the smoke set must cover: the protocol names the mod's source uses, and the names it builds at runtime. */
export interface Required {
  methods: string[];
  events: string[];
  /** Places where a name is built at runtime or a call's method is not a literal: the derivation cannot trust them. */
  problems: Problem[];
}

/** The text of the code token after `index`, the literal tokens skipped as their placeholders. */
function codeAfter(tokens: Token[], index: number, chars = 200): string {
  return tokens.slice(index).map((t) => (t.kind === "code" ? t.text : t.kind === "string" ? ` $S ` : ` $T `)).join("").slice(0, chars);
}

/** The source with each literal replaced by ` $S<token>$ ` (or `$T` for a template), and a way back to lines. */
function placeheld(tokens: Token[]) {
  const starts: number[] = [];
  let full = "";
  tokens.forEach((t, i) => {
    starts.push(full.length);
    full += t.kind === "code" ? t.text : ` $${t.kind === "string" ? "S" : "T"}${i}$ `;
  });
  const lineAt = (offset: number): number => {
    let i = starts.length - 1;
    while (i > 0 && starts[i] > offset) i--;
    const t = tokens[i];
    return t.kind === "code" ? t.line + (t.text.slice(0, offset - starts[i]).match(/\n/g) ?? []).length : t.line;
  };
  /** The literal at the start of `text`, if there is one. */
  const literal = (text: string) => {
    const m = /^\s*\$[ST](\d+)\$ ?/.exec(text);
    return m ? { index: Number(m[1]), token: tokens[Number(m[1])], length: m[0].length } : null;
  };
  return { full, lineAt, literal };
}

/** An object path such as `c`, `this.client` or `this.client?.inner`. */
const receiver = String.raw`[\w$]+(?:\??\.[\w$]+)*`;
/** The text before `call(method, params)` in a whole arrow forwarder: `(method, params) => x.` or `=> (x ? x.`. */
const arrowForwarder = new RegExp(String.raw`\(\s*method\s*,\s*params\s*\)\s*=>\s*\(?\s*(?:${receiver}\s*\?\s*)?${receiver}\??\.$`);
/** The text before it in a forwarding method: `call(method, params) { [try {] return [await] x.`. */
const methodForwarder = new RegExp(String.raw`(?:^|[\s;{}])(?:async\s+)?call\s*\(\s*method\s*,\s*params\s*\)\s*\{\s*(?:try\s*\{\s*)?return\s+(?:await\s+)?${receiver}\??\.$`);

/** One definition of a function or method: its parameter names, and whether a call can reach it bare or through an object. */
interface Definition {
  params: string[];
  /** Called as `name(…)`: a function declaration or expression, or an arrow bound to a variable. */
  bare: boolean;
  /** Called as `object.name(…)`: a class or object member, or a function stored in a property. */
  member: boolean;
}

/**
 * The control-flow keywords whose `(…)` is a condition, not a call or a parameter list. Only the ones that take a
 * parenthesised head are listed (`else if` ends in `if`).
 */
const controlWords = new Set(["if", "for", "while", "switch", "catch", "with"]);

/**
 * For each offset of the source, whether the innermost open `{` there opened a class or an object literal body: the
 * only places a bare `name(…) {` is a member. Elsewhere it is a call, then a block (a statement, or after `;` or `}`).
 */
function memberBodies(src: string): Uint8Array {
  const inBody = new Uint8Array(src.length + 1);
  const stack: boolean[] = [];
  let segment = 0;
  for (let i = 0; i < src.length; i++) {
    inBody[i] = stack.at(-1) ? 1 : 0;
    const c = src[i];
    if (c === "{") {
      const before = src.slice(segment, i).trimEnd();
      // A class body, or an object literal: a value position (after `=`, `(`, `,`, `:`, `[`, `?`, `return`).
      stack.push(/\bclass\b[^;{}]*$/.test(before) || /(?:[=(,:[?!&|]|(?<![\w$])return)$/.test(before));
    } else if (c === "}") stack.pop();
    if (c === "{" || c === "}" || c === ";") segment = i + 1;
  }
  inBody[src.length] = stack.at(-1) ? 1 : 0;
  return inBody;
}

/** True when the member name at `nameIndex` starts a class or object member: inside such a body, after `;`, `{`, `}`, `,`, a line break or a modifier. */
function startsMember(src: string, nameIndex: number, bodies: Uint8Array): boolean {
  if (!bodies[nameIndex]) return false;
  const from = Math.max(0, nameIndex - 40);
  const boundary = from === 0 ? /(?:^|[;{},\n])\s*(?:(?:static|async|get|set)\s+|\*\s*)*$/ : /[;{},\n]\s*(?:(?:static|async|get|set)\s+|\*\s*)*$/;
  return boundary.test(src.slice(from, nameIndex));
}

/** True when the `(` at `open` is the start of a function's or method's parameter list: `function name(`, or a member `name(`. */
function startsDefinition(src: string, open: number, bodies: Uint8Array): boolean {
  const from = Math.max(0, open - 80);
  const head = src.slice(from, open);
  if (/\bfunction\s*\*?\s*(?:[\w$]+\s*)?$/.test(head)) return true;
  const name = /([\w$]+)\s*$/.exec(head);
  return !!name && !controlWords.has(name[1]) && startsMember(src, from + name.index, bodies);
}

/** The index of the unmatched `(` that a point after `before` sits inside, or null. */
function enclosingParen(before: string): number | null {
  let depth = 0;
  for (let j = before.length - 1; j >= 0; j--) {
    const c = before[j];
    if (")]}".includes(c)) depth++;
    else if ("([{".includes(c)) {
      if (depth > 0) depth--;
      else return c === "(" ? j : null;
    }
  }
  return null;
}

/**
 * Each function or method the mod defines, by name: every definition. A `(` counts as a parameter list only when it
 * belongs to a definition: `function name(…) {` (a declaration, not a function expression's own name, which only its
 * body can see), `name = function (…) {`, `name = (…) =>`, or a method `name(…) {` inside a class or object body. A
 * call followed by a block (`const x = wrap(call)` then `{ … }`, or `go();` then `wrap(call)` then `{ … }`) is none of
 * these. Matching is by name: two classes that define the same method are not told apart.
 */
function functionParams(sources: string[]): Map<string, Definition[]> {
  const defs = new Map<string, Definition[]>();
  const add = (name: string, params: string, kind: Pick<Definition, "bare" | "member">) =>
    defs.set(name, [...(defs.get(name) ?? []), { params: params.split(",").map((p) => p.split("=")[0].trim()), ...kind }]);
  for (const src of sources) {
    const bodies = memberBodies(src);
    for (const m of src.matchAll(/\bfunction\s*\*?\s*([\w$]+)\s*\(([^()]*)\)\s*\{/g)) {
      // A declaration unless an expression's token comes before it (a function expression's own name is not visible
      // outside it). Semicolons are not required, so the line before may end in anything else.
      if (!/(?:[=(,:[?!&|]|=>|(?<![\w$])return)\s*(?:async\s+)?$/.test(src.slice(Math.max(0, m.index - 40), m.index))) add(m[1], m[2], { bare: true, member: false });
    }
    // A member: at the start of a class or object member, not after `function` (above) or inside an expression.
    for (const m of src.matchAll(/([\w$]+)\s*\(([^()]*)\)\s*\{/g)) {
      if (!controlWords.has(m[1]) && startsMember(src, m.index, bodies)) add(m[1], m[2], { bare: false, member: true });
    }
    // `name = function (…) {`, `name: function (…) {`, `name = (…) =>` and `name: (…) =>`; a variable is called bare, a
    // property or field through an object, and a plain `name =` could be either.
    for (const m of src.matchAll(/(?<![\w$])((?:(?:const|let|var)\s+)?)([\w$]+)\s*([=:])\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*\(([^()]*)\)\s*\{|\(([^()]*)\)\s*=>)/g)) {
      const declared = m[1] !== "";
      add(m[2], m[4] ?? m[5], { bare: declared || m[3] === "=", member: !declared });
    }
  }
  return defs;
}

/**
 * Where a value passed as an argument goes, given the text before it (ending in `(` or `,`): the callee, whether the mod
 * defines something that call can reach, and whether every such definition names that parameter `call`; null when the
 * text does not end inside a call.
 *
 * The receiver is matched only as far as the text shows it: `name(…)` can reach functions, `object.name(…)` only
 * members. Which object it is (`this.picker.present(call)` against `ui.present(call)`) would take types, so two classes
 * that both define `present` are not told apart, and the object may as well be one of herdr's or a library's as another
 * class of the mod: a member with that name in the mod is enough. That is safe while herdr's API builds no protocol
 * names, and a member that does not name its parameter `call` still fails the check.
 */
function passedTo(before: string, definitions: Map<string, Definition[]>): { callee: string | null; defined: boolean; named: boolean } | null {
  if (!/[(,]\s*$/.test(before)) return null;
  let depth = 0;
  let position = 0;
  for (let j = before.length - 1; j >= 0; j--) {
    const c = before[j];
    if (")]}".includes(c)) depth++;
    else if ("([{".includes(c)) {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (c !== "(") return null;
      const head = /([\w$]+)\s*$/.exec(before.slice(0, j));
      const callee = head?.[1] ?? null;
      const viaObject = /\??\.\s*$/.test(before.slice(0, head?.index ?? j));
      const defs = (callee ? definitions.get(callee) ?? [] : []).filter((d) => (viaObject ? d.member : d.bare));
      return { callee, defined: defs.length > 0, named: defs.length > 0 && defs.every((d) => d.params[position] === "call") };
    } else if (c === "," && depth === 0) position++;
  }
  return null;
}

/**
 * Where a forwarder goes, given the text before it: null when its calls stay named `call` (it is stored as `call`, or
 * passed to a function whose parameter there is `call` in every definition), else the problem.
 */
function forwarderDestination(before: string, definitions: Map<string, Definition[]>): string | null {
  if (/(?:^|[^\w$])call\s*[=:]\s*$/.test(before)) return null;
  const to = passedTo(before, definitions);
  if (!to) return "a (method, params) forwarder held by something not named `call`; the calls made through it would not be checked";
  if (to.named) return null;
  if (!to.callee || !to.defined) {
    return `a (method, params) forwarder passed to ${to.callee ?? "an expression"}, which the mod does not define, so the calls made through it cannot be checked`;
  }
  return `a (method, params) forwarder passed to ${to.callee}, whose parameter is not named \`call\`; the calls made through it would not be checked`;
}

/** The text after a parameter list's or argument list's closing `)`, given the text inside it after a point. */
function afterGroup(after: string): string | null {
  let depth = 0;
  for (let j = 0; j < after.length; j++) {
    const c = after[j];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) return c === ")" ? after.slice(j + 1) : null;
      depth--;
    }
  }
  return null;
}

/** An object path ending in `call`, such as `call`, `this.call` or `this.link.call`. */
const callPath = String.raw`(?:[\w$]+\??\.)*call`;

/**
 * The problem with a reference to `call` (`call` or `.call`) that is not called right there, given the text around
 * it; null for the forms that keep it named `call`, so that every call made through it is still a `call(` the check
 * reads: a parameter named `call`; an argument where every definition of the callee names that parameter `call`; a
 * whole forwarder assigned to `call`; and a copy from one `call` to another (`this.call = this.link.call`).
 */
function referenceProblem(before: string, after: string, dotted: boolean, definitions: Map<string, Definition[]>, bodies: Uint8Array): string | null {
  const name = dotted ? "`.call`" : "`call`";
  if (/^\s*[=:]\s*(?:async\s*)?\(\s*method\s*,\s*params\s*\)\s*=>/.test(after)) return null;
  if (new RegExp(String.raw`^\s*=\s*${callPath}\s*(?:;|\n|$)`).test(after)) return null;
  if (/(?:^|[^\w$.])(?:[\w$]+\??\.)*call\s*=\s*$/.test(before) && /^\s*(?:;|\n|$)/.test(after)) return null;
  if (/^\s*[,)]/.test(after)) {
    // A parameter: the list belongs to a definition (an arrow, or a function or method head) and is followed by a
    // body. Its uses are each a `call(` the check reads. A call followed by a block is not one.
    const open = enclosingParen(before);
    const body = /^\s*(\{|=>)/.exec(afterGroup(after) ?? "")?.[1];
    if (!dotted && open !== null && (body === "=>" || (body === "{" && startsDefinition(before, open, bodies)))) return null;
    // A condition (`if (call)`, `switch (call)`) tests the value and forwards nothing.
    if (open !== null && /(?:^|[^\w$.])(?:if|for|while|switch|catch|with)\s*$/.test(before.slice(Math.max(0, open - 20), open))) return null;
    const to = passedTo(before, definitions);
    if (to?.named) return null;
    if (to?.callee && to.defined) {
      return `${name} passed to ${to.callee}, whose parameter is not named \`call\`; the calls made through it would not be checked`;
    }
    if (to?.callee) return `${name} passed to ${to.callee}, which the mod does not define, so the calls made through it cannot be checked`;
  }
  return `${name} used without calling it (bound, applied, renamed or passed on); call it as \`call("…", …)\` so the check sees the method`;
}

/** Every protocol name the mod's source uses (outside `lib/protocol.js`), and every place one is built at runtime. */
export function requiredSet(modDir: string, root: string): Required {
  const names = protocolNames(readFileSync(join(modDir, "lib/protocol.js"), "utf8"));
  const known = new Set([...names.methods, ...names.events]);
  const namespaces = [...new Set([...names.methods, ...names.events].filter((n) => n.includes(".")).map((n) => n.split(".")[0]))];
  const prefix = new RegExp(`^(${namespaces.join("|")})\\.`);
  const methods = new Set<string>();
  const events = new Set<string>();
  const problems: Problem[] = [];
  const files = jsFiles(modDir).filter((f) => f !== "lib/protocol.js");
  const definitions = functionParams(files.map((rel) => placeheld(tokenize(readFileSync(join(modDir, rel), "utf8"))).full));
  for (const rel of files) {
    const file = relative(root, join(modDir, rel));
    const problem = (line: number, what: string) => problems.push({
      file, line, rule: "journey.smoke-coverage",
      message: `${what}; the coverage check reads protocol names from literals, so name the method or event as a string literal`,
    });
    const tokens = tokenize(readFileSync(join(modDir, rel), "utf8"));
    /** Literal tokens already reported as a name built at runtime. */
    const built = new Set<number>();
    tokens.forEach((t, i) => {
      if (t.kind === "string" && names.methods.includes(t.text)) methods.add(t.text);
      if (t.kind === "string" && names.events.includes(t.text)) events.add(t.text);
      if (t.kind === "template" && t.dynamic && prefix.test(t.text)) {
        built.add(i);
        problem(t.line, `a protocol name built at runtime (\`${t.text}\`)`);
      }
      if (t.kind === "string" && !known.has(t.text) && prefix.test(t.text) && /^\s*\+/.test(codeAfter(tokens, i + 1, 20))) {
        built.add(i);
        problem(t.line, `a protocol name built at runtime ("${t.text}" + …)`);
      }
    });
    const { full, lineAt, literal } = placeheld(tokens);
    const bodies = memberBodies(full);
    for (const m of full.matchAll(/\[\s*\$S(\d+)\$\s*,[^\]]*\]\s*\.join\s*\(/g)) {
      const t = tokens[Number(m[1])];
      if (namespaces.includes(t.text)) problem(t.line, `a protocol name built at runtime (["${t.text}", …].join)`);
    }
    for (const m of full.matchAll(/\[\s*\$S(\d+)\$\s*\]/g)) {
      if (tokens[Number(m[1])].text === "call") problem(lineAt(m.index), 'a call through ["call"]; write `.call(` so the check sees its method');
    }
    for (const m of full.matchAll(/(?<![\w$])call\s*\(/g)) {
      const before = full.slice(0, m.index);
      const after = full.slice(m.index + m[0].length);
      // A definition, `call(method, params) {`: its body is checked like every other call.
      if (/^\s*method\s*,\s*params(\s*=\s*\{\s*\})?\s*\)\s*\{/.test(after) && /(^|[\s;{}])(async\s+)?$/.test(before)) continue;
      const first = literal(after);
      if (first && /^\s*[,)]/.test(after.slice(first.length))) {
        if (first.token.kind === "string" && !names.methods.includes(first.token.text)) problem(first.token.line, `call("${first.token.text}"): no such protocol method`);
        // A name built from a namespace is reported above, once.
        continue;
      }
      if (first && built.has(first.index)) continue;
      if (/^\s*method\s*,\s*params\s*\)/.test(after)) {
        if (methodForwarder.test(before)) continue;
        const arrow = arrowForwarder.exec(before);
        if (arrow) {
          const where = forwarderDestination(full.slice(0, arrow.index), definitions);
          if (where) problem(lineAt(arrow.index), where);
          continue;
        }
      }
      problem(lineAt(m.index), `a call whose method is not a literal (call(${after.trim().split(/[,)]/)[0]}…)), other than a whole (method, params) forwarder`);
    }
    // `call` itself must only ever be called (or handed on under the same name): a reference that escapes could
    // carry a method name built anywhere.
    // Each match is the whole path (`this.link.call`, `x?.call`, `call`), so the text before it is what it sits in.
    for (const m of full.matchAll(/(?<![\w$])((?:[\w$]+\s*\??\.\s*)*)(\??\.\s*)?call(?![\w$])/g)) {
      const after = full.slice(m.index + m[0].length);
      if (/^\s*\(/.test(after)) continue;
      const why = referenceProblem(full.slice(0, m.index), after, Boolean(m[1] || m[2]), definitions, bodies);
      if (why) problem(lineAt(m.index), why);
    }
    for (const m of full.matchAll(/\.on\s*\(/g)) {
      const after = full.slice(m.index + m[0].length);
      // `EVENT[…]` is checked on its own, below.
      if (/^\s*\$S\d+\$\s*,/.test(after) || /^\s*EVENT\s*\[/.test(after)) continue;
      problem(lineAt(m.index), `an event handler whose event is not a literal (.on(${after.trim().split(",")[0]}…))`);
    }
    for (const m of full.matchAll(/(?<![\w$])EVENT\s*\[/g)) {
      if (/^\s*\$S\d+\$\s*\]/.test(full.slice(m.index + m[0].length))) continue;
      problem(lineAt(m.index), "EVENT[…] indexed with something other than a literal");
    }
  }
  return { methods: [...methods].sort(), events: [...events].sort(), problems };
}

/** One logged line of Earful's test-mode protocol log (`protocol-log.jsonl`). */
interface LogLine {
  pid: number;
  connection: number;
  client: string;
  request?: string;
  event?: string;
}

/** What one path's mod connections used: the methods that reached a handler and the events received. */
export interface Traffic {
  methods: string[];
  events: string[];
}

/** The mod's own traffic in a protocol log: only connections whose `hello` named `client`; null when there is no log. */
export function modTraffic(log: string | null, client: string): Traffic | null {
  if (log === null) return null;
  const lines = log.split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogLine);
  const mine = new Set(lines.filter((l) => l.request === "hello" && l.client === client).map((l) => `${l.pid}/${l.connection}`));
  const ours = lines.filter((l) => mine.has(`${l.pid}/${l.connection}`));
  return {
    methods: [...new Set(ours.flatMap((l) => (l.request ? [l.request] : [])))].sort(),
    events: [...new Set(ours.flatMap((l) => (l.event ? [l.event] : [])))].sort(),
  };
}

/** The problems of a run that included every `@smoke` path: what the paths' traffic together left out. */
export function coverageProblems(required: Required, smoke: { id: string; traffic: Traffic | null }[], modFile: string): Problem[] {
  const problem = (message: string): Problem => ({ file: modFile, rule: "journey.smoke-coverage", message });
  if (smoke.length === 0) return [problem("no journey path is tagged @smoke; tag the smoke set (ADR 0021) with Playwright's `tag` option")];
  const out: Problem[] = [...required.problems];
  for (const p of smoke) {
    if (!p.traffic) out.push(problem(`@smoke path ${p.id} has no protocol log: Earful's test mode did not write protocol-log.jsonl`));
    else if (p.traffic.methods.length === 0) out.push(problem(`@smoke path ${p.id} logged no call from the mod's connection`));
  }
  const used = { methods: new Set(smoke.flatMap((p) => p.traffic?.methods ?? [])), events: new Set(smoke.flatMap((p) => p.traffic?.events ?? [])) };
  const missingMethods = required.methods.filter((m) => !used.methods.has(m));
  const missingEvents = required.events.filter((e) => !used.events.has(e));
  if (missingMethods.length || missingEvents.length) {
    const what = [...missingMethods, ...missingEvents.map((e) => `${e} (event)`)].join(", ");
    out.push(problem(`the @smoke paths do not use ${what}, which the mod's code names; tag a path that does @smoke, or add a step`));
  }
  return out;
}
