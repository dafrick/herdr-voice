// The journey runner's sample mod: a label that two commands change, so the sample journey has two paths.
// `herdr-app do journey-sample.greet` shows "Hello", `... .wave` shows "Waved".
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { nextCommand, notify, theme } from "herdr";

const labels = { greet: "Hello", wave: "Waved" };

export default class Sample extends View {
  init(_props, cx) {
    this.label = "Ready";
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (!(command in labels)) continue;
        this.label = labels[command];
        notify({ title: this.label, level: "info" });
        cx.notify();
      }
    });
  }

  render() {
    const t = theme();
    return v_flex().size_full().bg(t.surface).p(16).gap(8)
      .child(div().text_size(12).text_color(t.muted).child("Journey sample"))
      .child(div().text_size(24).font_semibold().text_color(t.foreground).child(this.label));
  }
}
