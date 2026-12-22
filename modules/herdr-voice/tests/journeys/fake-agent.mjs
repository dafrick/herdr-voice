// A stand-in for a coding agent in journeys: an input line that shows what is typed or pasted and says when Enter
// sends it, so a journey can see that dictated text lands in the input and is not submitted. Control keys show as
// ^X. Run by Node in a
// sandbox terminal: `node fake-agent.mjs [--no-paste]`. With bracketed paste on (the default) it asks the terminal
// for bracketed paste, as agents' input boxes do; `--no-paste` leaves it off, as a plain program would. `--demo`
// draws it as the README demo shows it: an earlier exchange and an input line between two rules, plain on purpose,
// so it looks like no real product. `--blank` draws nothing at all, for a picture of the mic alone. `--prompt <row>`
// draws only `› ` and the input on that row, for the gallery card; F12 hides or shows its cursor, so a journey can
// take the frames of a blinking cursor while the window stays still between them.
const paste = !process.argv.includes("--no-paste");
const demo = process.argv.includes("--demo");
const blank = process.argv.includes("--blank");
const promptAt = process.argv.indexOf("--prompt");
const promptRow = promptAt > 0 ? Number(process.argv[promptAt + 1]) : 0;
let cursorShown = true;
const titleAt = process.argv.indexOf("--title");
const title = titleAt > 0 ? process.argv[titleAt + 1] : "agent";
let input = "";
let sent = [];
let pasting = false;

const dim = (s) => `\x1b[2m${s}\x1b[22m`;
const bold = (s) => `\x1b[1m${s}\x1b[22m`;

/** The demo look; the cursor ends after the input. */
function drawDemo() {
  const width = Math.max(40, (process.stdout.columns || 80) - 2);
  const exchange = (prompt, ...reply) => ["", bold(`» ${prompt}`), ...reply.map((l) => `  ${l}`)];
  const history = [
    ...exchange("Why does checkout fail on Safari?", "The cart total was read before the page loaded. Fixed in checkout.ts;", "the checkout tests pass."),
    ...sent.flatMap((s) => exchange(s, dim("Working…"))),
  ];
  const field = `▸ ${input}`;
  const lines = [
    `\x1b]0;${title}\x07\x1b[H\x1b[2J${dim("agent · ~/shop")}`,
    ...history,
    "",
    dim("─".repeat(width)),
    field,
    dim("─".repeat(width)),
    dim("Enter to send"),
  ];
  const row = lines.length - 2;
  process.stdout.write(`${lines.join("\r\n")}\x1b[${row};${field.length + 1}H`);
}

function draw() {
  if (promptRow) {
    const cursor = cursorShown ? "\x1b[?25h" : "\x1b[?25l";
    return process.stdout.write(`\x1b]0;${title}\x07\x1b[H\x1b[2J\x1b[${promptRow};1H› ${input}${cursor}`);
  }
  if (blank) return process.stdout.write(`\x1b]0;${title}\x07\x1b[?25l\x1b[H\x1b[2J`);
  if (demo) return drawDemo();
  const lines = [
    `\x1b]0;${title}\x07\x1b[H\x1b[2JFake agent · bracketed paste ${paste ? "on" : "off"}`,
    "",
    ...sent.map((s) => `sent: ${s}`),
    "",
    ...`> ${input}`.split("\n"),
  ];
  process.stdout.write(lines.join("\r\n"));
}

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
if (paste) process.stdout.write("\x1b[?2004h");
process.stdin.on("data", (data) => {
  let rest = data;
  while (rest.length) {
    if (promptRow && rest.startsWith("\x1b[24~")) {
      cursorShown = !cursorShown;
      rest = rest.slice(5);
    } else if (rest.startsWith("\x1b[200~")) {
      pasting = true;
      rest = rest.slice(6);
    } else if (rest.startsWith("\x1b[201~")) {
      pasting = false;
      rest = rest.slice(6);
    } else if (rest[0] === "\x03") {
      process.exit(0);
    } else if (rest[0] === "\r" && !pasting) {
      sent.push(input);
      input = "";
      rest = rest.slice(1);
    } else if (rest[0] === "\x7f") {
      input = input.slice(0, -1);
      rest = rest.slice(1);
    } else if (rest[0] < " " && rest[0] !== "\r" && rest[0] !== "\n" && rest[0] !== "\t" && rest[0] !== "\x1b") {
      // Other control keys show as ^X (Ctrl+Space as ^@), so a journey can see a key reached the program.
      input += `^${String.fromCharCode(rest.charCodeAt(0) + 64)}`;
      rest = rest.slice(1);
    } else {
      input += rest[0] === "\r" ? "\n" : rest[0];
      rest = rest.slice(1);
    }
  }
  draw();
});
draw();
