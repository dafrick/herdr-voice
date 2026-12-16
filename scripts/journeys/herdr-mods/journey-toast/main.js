// Journeys only: herdr's own toast (toast.js, copied from the sandbox's mods/toast when it starts), drawn unchanged.
// It also records the notification it shows in shared "journey.notes" while it is open, which the `herdr` fixture
// reads for `expect(herdr).toShowNote(...)`.
//
// herdr closes a notification after 5 s, so whether one is in a screenshot would depend on timing. In journeys a
// notification is held open instead: when herdr closes it, it is posted again with no timeout. The fixture ends it
// for good with the command `journey-toast.release-<overlay id>` once the step that asserted it has ended. (The
// decision is made without waiting: closing a mod copy cancels its pending calls.)
import Toast from "./toast.js";
import { closeOverlay, nextCommand, notify, props, setShared, shared } from "herdr";

const notesKey = "journey.notes";

export default class JourneyToast extends Toast {
  init(initProps, cx) {
    super.init?.(initProps, cx);
    const p = props() ?? {};
    this.props = p;
    this.released = false;
    this.note = { id: p.overlay ?? null, title: p.title ?? "", body: p.body ?? "", level: p.level ?? "info" };
    setShared(notesKey, [...(shared(notesKey) ?? []), this.note]);
    cx.spawn(async () => {
      for (;;) {
        if ((await nextCommand()) !== `release-${this.note.id}`) continue;
        this.released = true;
        closeOverlay(this.note.id);
        return;
      }
    });
  }

  close(cx) {
    super.close?.(cx);
    setShared(notesKey, (shared(notesKey) ?? []).filter((n) => n.id !== this.note.id));
    if (this.released) return;
    const { title, body, level, icon, action } = this.props;
    notify({ title: title ?? "", body, level, icon, action, timeout: null });
  }
}
