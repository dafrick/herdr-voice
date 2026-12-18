// "Insert again" in the popup (mod/lib/result.js; herdr-app-ui spec "Result and settings popup").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { insertAgain } from "../../mod/lib/result.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { EarfulError } from "../../mod/lib/rpc.js";

const gone = () => new EarfulError(-32004, "The target terminal does not exist", { code: "target_not_found" });

/** A fake `call` that records its calls; the dictation's own pane is gone unless `alive`. */
function earful({ alive = false } = {}) {
  const calls: [string, unknown][] = [];
  const call = async (method: string, params: { target?: unknown }) => {
    calls.push([method, params]);
    if (!params.target && !alive) throw gone();
    return { code: "inserted", notes: [] };
  };
  return { call, calls };
}

test("insert again goes to the dictation's own pane while it is there", async () => {
  const { call, calls } = earful({ alive: true });
  assert.deepEqual(await insertAgain(call, "t7"), { delivery: { code: "inserted", notes: [] } });
  assert.deepEqual(calls, [["result.deliver", { sink: "herdr-terminal" }]]);
});

test("insert again after the pane closed goes to the focused terminal (rc.1 UX trial)", async () => {
  const { call, calls } = earful();
  assert.deepEqual(await insertAgain(call, "vps/t3"), { delivery: { code: "inserted", notes: [] } });
  assert.deepEqual(calls[1], ["result.deliver", { sink: "herdr-terminal", target: { machine: "vps", terminal: "t3" } }]);
});

test("insert again after the pane closed, with no terminal focused, says what to do, not Earful's words", async () => {
  const { call, calls } = earful();
  assert.deepEqual(await insertAgain(call, null), { message: "Focus a terminal, then Insert again" });
  assert.equal(calls.length, 1);
});

test("other failures still reject", async () => {
  const call = async () => {
    throw new EarfulError(-32005, "there is no kept result", { code: "no_result" });
  };
  await assert.rejects(insertAgain(call, "t1"), /no kept result/);
});
