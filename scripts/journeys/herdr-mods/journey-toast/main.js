// Journeys only: herdr's own toast (toast.js, copied from the sandbox's mods/toast when it starts), drawn unchanged,
// which also records the notification it shows in shared "journey.notes" until it closes. The `herdr` fixture
// reads that from shared.json for `expect(herdr).toShowNote(...)`.
import Toast from "./toast.js";
import { props, setShared, shared } from "herdr";

const key = "journey.notes";

export default class JourneyToast extends Toast {
  init(_props, _cx) {
    const p = props() ?? {};
    this.note = { id: p.overlay ?? null, title: p.title ?? "", body: p.body ?? "", level: p.level ?? "info" };
    setShared(key, [...(shared(key) ?? []), this.note]);
  }

  close() {
    setShared(key, (shared(key) ?? []).filter((n) => n.id !== this.note.id));
  }
}
