// One path that dies part way with its sandbox running (#158): LEAK_FIXTURE=fail throws, so the fixture's teardown
// runs; LEAK_FIXTURE=kill kills the worker, so no teardown runs and only the sandbox's watchdog is left to stop it.
import { test } from "../../journey.ts";

test("A path that dies part way", async ({ herdr }) => {
  if (!(await herdr.status())) throw new Error("the sandbox did not answer");
  if (process.env.LEAK_FIXTURE === "kill") process.kill(process.pid, "SIGKILL");
  throw new Error("the path fails part way, with its sandbox running");
});
