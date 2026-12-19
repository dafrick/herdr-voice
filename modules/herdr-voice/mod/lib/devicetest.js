// Live levels per microphone from Earful's device test (`devices.monitor`, design 17), for setup's "We can't hear
// you" and the popup's microphone picker: which events count, the rows of a microphone list, and the picker's test.
// Plain JavaScript without herdr imports, so Node tests it (tests/unit/devicetest.test.ts).

/** A level at or below this counts as silence (Earful's levels are 0..1 on a scale from -60 dBFS). */
export const FLOOR = 0.05;

/**
 * Takes an `event.devices` into `t` (`{testId, test, testEnded}`) when it belongs to the test `devices.monitor`
 * last answered with; returns whether it did. A replaced test's late events, and another client's, never count.
 */
export function takeDevices(t, levels) {
  if (!t.testId || levels?.test_id !== t.testId) return false;
  t.test = levels;
  if (levels.ended) t.testEnded = true;
  return true;
}

/**
 * A microphone list: "System default" (naming the default) and each device, with its live levels from the latest
 * `event.devices` (`test`), why it can't be tested, and whether it hears anything now.
 * `{id, label, levels: number[] | null, detail: string | null, heard, stopped}` (`stopped`: the test has ended); `id` is what the config's `device` takes.
 */
export function deviceRows(devices, test) {
  const live = new Map((test?.devices ?? []).map((d) => [d.name, d]));
  const fallback = (devices ?? []).find((d) => d.default);
  // After the test has ended its bars stand still at the floor, so they never look live.
  const stopped = Boolean(test?.ended);
  const row = (id, label, name) => {
    const l = name === undefined ? undefined : live.get(name);
    let levels = Array.isArray(l?.levels) && !l.detail ? l.levels : null;
    if (levels && stopped) levels = levels.map(() => 0);
    return { id, label, levels, detail: l?.detail ?? null, heard: Boolean(levels?.some((v) => v > FLOOR)), stopped };
  };
  return [
    row("system", fallback ? `System default (${fallback.name})` : "System default", fallback?.name),
    ...(devices ?? []).map((d) => row(d.name, d.name, d.name)),
  ];
}

/**
 * The popup's microphone picker (spec "Choosing a microphone"): its test runs while it is open and no dictation is
 * active. `call(method, params)` is the client's.
 */
export class DevicePicker {
  constructor() {
    this.open = false;
    this.testId = null;
    this.test = null;
    /** True when no test runs: it ended (60 s, a dictation), was refused, or could not start during a dictation. */
    this.testEnded = false;
    this.starting = false;
    /** The row the arrow keys are on, -1 for none. */
    this.highlight = -1;
    /** The connection closed while the picker was open: its test starts again on the next one (suspend). */
    this.resume = false;
    // Counts starts and closes, so a `devices.monitor` answer that comes after either is not taken as current.
    this.generation = 0;
  }

  /** Opens the picker, on row `at` (the current device), and starts its test unless a dictation is `active`. */
  async present(call, active, at = -1) {
    this.open = true;
    this.highlight = at;
    await this.listen(call, active);
  }

  /** Starts the test (again, for "Listen again"); during a dictation nothing starts. */
  async listen(call, active) {
    if (!this.open || this.starting || (this.testId && !this.testEnded)) return;
    Object.assign(this, { testId: null, test: null, testEnded: true });
    if (active) return;
    const generation = ++this.generation;
    this.starting = true;
    this.testEnded = false;
    try {
      const started = await call("devices.monitor", {});
      if (generation !== this.generation) {
        // Closed while it started: close the microphones again.
        if (!this.open) await call("devices.unmonitor", {}).catch(() => {});
        return;
      }
      this.testId = started?.test_id ?? null;
      if (!this.testId) this.testEnded = true;
    } catch {
      // Refused (`busy`: a dictation started meanwhile) or failed: nothing runs.
      if (generation === this.generation) this.testEnded = true;
    } finally {
      if (generation === this.generation) this.starting = false;
    }
  }

  /** Takes an `event.devices` while the picker is open; returns whether it was this test's. */
  accept(levels) {
    return this.open && takeDevices(this, levels);
  }

  /** Whether "Listen again" shows: the picker is open, no test runs and no dictation is `active`. */
  listenAgain(active) {
    return this.open && !active && !this.starting && this.testEnded;
  }

  /** Moves the highlight one row down (or up) through `n` rows, wrapping. */
  move(n, down) {
    const i = this.highlight;
    this.highlight = i < 0 ? (down ? 0 : n - 1) : (i + (down ? 1 : n - 1)) % n;
  }

  /** The list, with each device's live level. */
  rows(devices) {
    return deviceRows(devices, this.test);
  }

  /** Closes the picker and stops its test. */
  async hide(call) {
    const running = this.starting || (this.testId && !this.testEnded);
    this.generation++;
    Object.assign(this, { open: false, testId: null, test: null, testEnded: false, starting: false, resume: false, highlight: -1 });
    if (running) await call("devices.unmonitor", {}).catch(() => {});
  }

  /**
   * The connection the test ran on closed: the picker stays open, on the same row, its bars still, until `listen`
   * on a new connection (`resume` set) or `hide`. Earful ended the test with the connection.
   */
  suspend() {
    if (!this.open) return;
    this.generation++;
    Object.assign(this, { testId: null, testEnded: false, starting: true, resume: true });
  }

  /** Picks `id` (`system` for the default): the picker closes and its test stops. Returns `id`. */
  async pick(call, id) {
    await this.hide(call);
    return id;
  }
}

/** What a key does in the open microphone list: `down`, `up`, `pick` (Enter), `listen` (L), `close` (Esc) or null. */
export function pickerKeyAction(key) {
  const actions = { down: "down", up: "up", enter: "pick", l: "listen", escape: "close" };
  return actions[String(key ?? "").toLowerCase()] ?? null;
}

/**
 * The popup's connection to Earful with its microphone picker: one connection at a time, and no test once the
 * popup has closed. `client` is an RpcClient (`call`, `close`, `onClose`). When the connection closes by itself, the
 * client is let go, so the next action connects again, and `onDrop()` tells the popup. Earful closes it when it
 * stops; herdr-app closes it when the mod falls 8 messages behind in reading, which the live levels (10 a second)
 * can do on a loaded machine (#47). An open microphone list stays open; `resume()` restarts its test once the popup
 * has connected again.
 */
export class PickerConnection {
  constructor({ onDrop = null } = {}) {
    this.picker = new DevicePicker();
    this.client = null;
    this.closed = false;
    this.onDrop = onDrop;
    this.call = (method, params) => (this.client ? this.client.call(method, params) : Promise.reject(new Error("Not connected to Earful")));
  }

  /**
   * Connects with `open()`, after stopping the previous connection's test and closing it (Earful stops a test only
   * for the connection that started it). Returns the client, or null when the popup closed meanwhile.
   */
  async connect(open) {
    this.drop();
    const client = await open();
    if (this.closed) {
      client.close();
      return null;
    }
    this.client = client;
    client.onClose?.(() => {
      // Closed on purpose (drop, close) or replaced: nothing to tell.
      if (this.client !== client) return;
      this.client = null;
      // Earful ends a device test with its connection; nothing is left to stop.
      this.picker.suspend();
      if (!this.closed) this.onDrop?.();
    });
    return client;
  }

  /** Stops the picker's test and closes the connection. */
  drop() {
    const client = this.client;
    if (!client) return;
    this.client = null;
    this.picker.hide((method, params) => client.call(method, params));
    client.close();
  }

  /** Opens the picker (see DevicePicker.present), unless the popup has closed or is not connected. */
  async showPicker(active, at) {
    if (this.closed || !this.client) return;
    await this.picker.present(this.call, active, at);
  }

  /**
   * After a dropped connection: starts the test of a picker the drop left open again, on the new connection (none
   * during a dictation, `active`); without a connection the picker closes.
   */
  async resume(active) {
    const p = this.picker;
    if (!p.resume) return;
    if (!this.client || this.closed) {
      await p.hide(async () => {});
      return;
    }
    Object.assign(p, { resume: false, starting: false, testEnded: true });
    await p.listen(this.call, active);
  }

  /** Closes the picker and stops its test, keeping the connection (for setup, which has its own). */
  async hidePicker() {
    if (this.client) await this.picker.hide(this.call);
    else await this.picker.hide(async () => {});
  }

  /** The popup closes: the test stops and the connection closes, now or once it connects. */
  close() {
    this.closed = true;
    this.drop();
  }
}
