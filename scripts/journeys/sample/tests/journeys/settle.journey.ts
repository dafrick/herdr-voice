// The runner's check that a screenshot after no input still waits for a change the app makes on its own (a timer,
// an Earful event, a popup that closes itself): the screenshot is one capture only when it matches the last settled
// frame, and otherwise settles in full (lib/herdr.ts `settle`). The sample mod counts down with no input; the step
// that sees it counting takes its screenshot, and the next step finds the countdown already done, at once.
import { expect, test } from "../../../journey.ts";

test.describe("Sample: a change with no input", () => {
  test("Count down", async ({ herdr, journey }) => {
    await journey.you("countdown", "You run journey-sample.countdown; the mod says Soon", () => herdr.do("journey-sample.countdown"));
    await journey.check("counting", "Later, with no input, the mod counts down", async () => {
      await expect(herdr).toShowInMod("journey-sample", "counting", { keep: true });
    });
    await journey.check("later", "Its screenshot waited for the countdown to end: the mod says Later at once", async () => {
      // timing: no wait at all, so the step finds only what the screenshot before it waited for; asserts no duration
      await expect(herdr).toShowInMod("journey-sample", "Later", { timeout: 0, keep: true });
    });
  });
});
