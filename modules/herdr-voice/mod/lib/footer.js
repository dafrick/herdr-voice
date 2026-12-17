// The popup's footer (design 20): the lines beside Save, which stay at the bottom while the settings scroll. The
// last message and, while a dictation is active, the lock note both show. The popup draws exactly these lines and
// its journey record lists exactly these, so a journey never asserts a line the person cannot see (ADR 0018).

export const LOCK_NOTE = "Settings apply once the dictation ends";

/** The footer's lines, top to bottom: `[{level, text}]`. `config`: whether Earful's settings are loaded. */
export function footerLines({ active, config, message }) {
  const lines = [];
  if (message) lines.push(message);
  if (active && config) lines.push({ level: "info", text: LOCK_NOTE });
  return lines;
}
