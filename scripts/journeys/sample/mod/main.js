// The journey runner's sample mod: a label that two commands change, so the sample journey has two paths.
// `herdr-app do journey-sample.greet` shows "Hello", `... .wave` shows "Waved". `... .countdown` shows "Soon", then,
// with no further input, counts down 3, 2, 1 and shows "Later" (settle.journey.ts); it records what it shows as
// shared `journey.shown.journey-sample` for toShowInMod.
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { nextCommand, notify, setShared, theme } from "herdr";

const labels = { greet: "Hello", wave: "Waved" };
/** The countdown starts well after the screenshot of the step that asked for it has settled. */
const countdownDelayMs = 6000;
const tickMs = 500;

export default class Sample extends View {
  init(_props, cx) {
    this.label = "Ready";
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "countdown") {
          this.show("Soon", cx);
          cx.spawn(async (cx) => {
            await cx.sleep(countdownDelayMs);
            for (const n of ["3", "2", "1"]) {
              this.show(n, cx, "counting");
              await cx.sleep(tickMs);
            }
            this.show("Later", cx);
          });
          continue;
        }
        if (!(command in labels)) continue;
        this.label = labels[command];
        notify({ title: this.label, level: "info" });
        cx.notify();
      }
    });
  }

  show(label, cx, state = label) {
    this.label = label;
    setShared("journey.shown.journey-sample", { shown: [label, state] });
    cx.notify();
  }

  render() {
    const t = theme();
    return v_flex().size_full().bg(t.surface).p(16).gap(8)
      .child(div().text_size(12).text_color(t.muted).child("Journey sample"))
      .child(div().text_size(24).font_semibold().text_color(t.foreground).child(this.label));
  }
}
