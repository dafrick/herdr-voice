// A stand-in for a coding agent in journeys: an input line that shows what is typed or pasted and says when Enter
// sends it, so a journey can see that dictated text lands in the input and is not submitted. Run by Node in a
// sandbox terminal: `node fake-agent.mjs [--no-paste]`. With bracketed paste on (the default) it asks the terminal
// for bracketed paste, as agents' input boxes do; `--no-paste` leaves it off, as a plain program would.
const paste = !process.argv.includes("--no-paste");
const titleAt = process.argv.indexOf("--title");
const title = titleAt > 0 ? process.argv[titleAt + 1] : "agent";
let input = "";
let sent = [];
let pasting = false;

function draw() {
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
    if (rest.startsWith("\x1b[200~")) {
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
    } else {
      input += rest[0] === "\r" ? "\n" : rest[0];
      rest = rest.slice(1);
    }
  }
  draw();
});
draw();
