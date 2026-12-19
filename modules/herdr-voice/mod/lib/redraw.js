// At most one redraw per interval for a stream of live levels, with one trailing redraw so the last level is always
// drawn. Each redraw takes the window's thread, which herdr-app also needs to hand the mod its next message; drawing
// every one of 10 levels a second leaves the reader behind on a busy machine, and herdr-app then closes the
// connection (#47). Plain JavaScript without herdr imports, so Node tests it (tests/unit/redraw.test.ts).

/** How often the microphone lists redraw their live levels: 5 times a second (Earful sends 10). */
export const LEVELS_MS = 200;

export class Redraw {
  /** `now()` gives ms; `after(ms, fn)` runs `fn` later (herdr's `cx.timer.after`, a fake in tests). */
  constructor(ms, now = () => Date.now()) {
    this.ms = ms;
    this.now = now;
    this.last = -Infinity;
    this.pending = false;
  }

  /**
   * Asks for a redraw: `draw()` now, or once the interval has passed (one trailing call, however many asked); the
   * trailing call gets what `after` hands its callback (herdr's timer gives it a `cx`).
   */
  request(draw, after) {
    const wait = this.ms - (this.now() - this.last);
    if (wait <= 0) {
      this.last = this.now();
      draw();
    } else if (!this.pending) {
      this.pending = true;
      after(wait, (...args) => {
        this.pending = false;
        this.last = this.now();
        draw(...args);
      });
    }
  }
}
