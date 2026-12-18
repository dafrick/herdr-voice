// The popup's last result (herdr-app-ui spec "Result and settings popup"). Plain JavaScript without herdr imports,
// so Node tests it (tests/unit/result.test.ts).
import { targetOf } from "./control.js";
import { ERROR, SINK } from "./known.js";

/**
 * "Insert again": the kept result into the dictation's own pane (ADR 0012) and, when that pane has closed, into
 * `focused`, the focused terminal (rc.1 UX trial: Earful's "The target terminal does not exist" is no help).
 * `call(method, params)` is the client's. Resolves `{delivery}` (Earful's outcome), or `{message}` when no terminal
 * is focused to take it; rejects as `call` does otherwise.
 */
export async function insertAgain(call, focused) {
  try {
    return { delivery: await call("result.deliver", { sink: SINK["herdr-terminal"] }) };
  } catch (e) {
    if (!e?.is?.(ERROR.target_not_found)) throw e;
  }
  if (!focused) return { message: "Focus a terminal, then Insert again" };
  return { delivery: await call("result.deliver", { sink: SINK["herdr-terminal"], target: targetOf(focused) }) };
}
