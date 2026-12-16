// The journey runner's own sample (task 2.10): the sample mod shows a label; two paths share their first steps and
// differ by the command they send, so the storyboard shows the shared steps once and then both branches.
import { expect, test } from "../../../journey.ts";
import type { Herdr, Journey } from "../../../journey.ts";

test.describe("Sample: greet or wave", () => {
  const start = async (herdr: Herdr, journey: Journey) => {
    await journey.note("start", "herdr-app starts with the sample mod docked on the right", () => {});
    await journey.check("ready", "The mod is loaded and reports no error", async () => {
      await expect(herdr).toReportNoErrors();
    });
  };

  test("Greet", async ({ herdr, journey }) => {
    await start(herdr, journey);
    await journey.you("greet", "You run journey-sample.greet", { branch: "greet" }, () => herdr.do("journey-sample.greet"));
    await journey.outcome("hello", "The mod and a note say Hello", () => expect(herdr).toShowNote("Hello"));
  });

  test("Wave", async ({ herdr, journey }) => {
    await start(herdr, journey);
    await journey.you("wave", "You run journey-sample.wave", { branch: "wave" }, () => herdr.do("journey-sample.wave"));
    await journey.outcome("waved", "The mod and a note say Waved", () => expect(herdr).toShowNote("Waved"));
  });
});
