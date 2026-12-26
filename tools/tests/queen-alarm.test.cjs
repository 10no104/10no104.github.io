const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");
const start = source.indexOf("\n}", source.indexOf("function hasAudibleOperationsAlerts(")) + 2;
const alarm = source.slice(start, source.indexOf("function syncUnconfirmedRequestAlert(", start));

// Drive the real alarm routines without sound hardware, real timers or a staff session.
function queen() {
  const contexts = [];
  const notes = [];
  const intervals = new Map();
  const silentAlerts = { hidden: false };
  class AudioContext {
    constructor() {
      this.state = q.initialState;
      this.currentTime = 0;
      contexts.push(this);
    }
    createOscillator() {
      return {
        frequency: { setValueAtTime() {} }, connect() {}, stop() {},
        start: time => notes.push(time)
      };
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
    resume() {
      return new Promise((resolve, reject) => {
        this.resumeAudio = () => {
          if (this.state !== "closed") this.state = "running";
          resolve();
        };
        this.rejectAudio = () => reject(new Error("Audio activation denied"));
      });
    }
    async close() { this.state = "closed"; }
  }

  let nextHandle = 0;
  const q = vm.createContext({
    state: { orderSoundEnabled: true, orderAlarmUnlocked: false, orderAlarmUnsupported: false },
    contexts, notes, intervals, pending: true, initialState: "running",
    staffLocked: false, orderAlarmAudioContext: null, orderAlarmIntervalHandle: null, resumingOrderAlarm: null,
    ORDER_ALARM_REPEAT_MS: 2200,
    window: {
      AudioContext,
      setInterval(callback, delay) {
        intervals.set(++nextHandle, { callback, delay });
        return nextHandle;
      },
      clearInterval(handle) { intervals.delete(handle); },
      setTimeout() {}, clearTimeout() {}
    },
    document: { getElementById: () => silentAlerts },
    hasAudibleOperationsAlerts: () => q.pending,
    syncUnconfirmedRequestAlert() {}
  });
  vm.runInContext(alarm, q);
  return q;
}

test("a pending alert rings once immediately and uses a single repeat timer until cleared", async () => {
  const q = queen();
  q.startOrderAlarm();
  assert.equal(q.intervals.size, 0);
  assert.equal(await q.enableOrderAlarm(), true);
  q.startOrderAlarm();
  q.startOrderAlarm();
  assert.equal(q.intervals.size, 1);
  const { callback, delay } = q.intervals.get(q.orderAlarmIntervalHandle);
  assert.equal(delay, q.ORDER_ALARM_REPEAT_MS);
  const pattern = q.notes.length;
  assert.ok(pattern > 0);
  callback();
  assert.equal(q.notes.length, 2 * pattern);
  q.pending = false;
  callback();
  assert.equal(q.intervals.size, 0);
  q.startOrderAlarm();
  assert.equal(q.notes.length, 2 * pattern);
  q.pending = true;
  q.startOrderAlarm();
  assert.equal(q.notes.length, 3 * pattern);
  q.stopOrderAlarm();
  q.stopOrderAlarm();
  assert.equal(q.orderAlarmIntervalHandle, null);
  assert.equal(q.intervals.size, 0);
});

test("mute closes the context and pending alerts stay silent until explicit re-enable", async () => {
  const q = queen();
  await q.enableOrderAlarm();
  q.startOrderAlarm();
  const pattern = q.notes.length;
  q.muteOrderAlarm();
  assert.equal(q.state.orderSoundEnabled, false);
  assert.equal(q.state.orderAlarmUnlocked, false);
  assert.equal(q.contexts[0].state, "closed");
  assert.equal(q.orderAlarmAudioContext, null);
  assert.equal(await q.enableOrderAlarm(), false);
  q.startOrderAlarm();
  q.ringOrderAlarm();
  assert.equal(q.contexts.length, 1);
  assert.equal(q.intervals.size, 0);
  assert.equal(q.notes.length, pattern);
  q.state.orderSoundEnabled = true;
  assert.equal(await q.enableOrderAlarm(), true);
  q.startOrderAlarm();
  assert.equal(q.contexts.length, 2);
  assert.equal(q.notes.length, 2 * pattern);
  assert.equal(q.intervals.size, 1);
});

test("activation waits for a suspended context and does not ring without a pending alert", async () => {
  const q = queen();
  q.initialState = "suspended";
  const activation = q.enableOrderAlarm();
  q.pending = false;
  assert.equal(q.state.orderAlarmUnlocked, false);
  q.contexts[0].resumeAudio();
  assert.equal(await activation, true);
  q.startOrderAlarm();
  assert.equal(q.notes.length, 0);
  assert.equal(q.intervals.size, 0);
  q.pending = true;
  q.startOrderAlarm();
  assert.ok(q.notes.length > 0);
});

test("an unlocked context cannot override mute or staff lock", async () => {
  for (const gate of ["muted", "locked"]) {
    const q = queen();
    await q.enableOrderAlarm();
    if (gate === "muted") q.state.orderSoundEnabled = false;
    else q.staffLocked = true;
    q.startOrderAlarm();
    q.ringOrderAlarm();
    q.playOrderAlarmPattern();
    assert.equal(await q.enableOrderAlarm(), false);
    assert.equal(q.notes.length, 0, gate);
    assert.equal(q.intervals.size, 0, gate);
  }
});

test("a late audio activation cannot undo mute or disable a replacement context", async () => {
  for (const settle of ["resumeAudio", "rejectAudio"]) {
    const q = queen();
    q.initialState = "suspended";
    const stale = q.enableOrderAlarm();
    q.muteOrderAlarm();
    q.initialState = "running";
    q.state.orderSoundEnabled = true;
    assert.equal(await q.enableOrderAlarm(), true);
    q.contexts[0][settle]();
    assert.equal(await stale, false);
    assert.equal(q.state.orderAlarmUnlocked, true);
    assert.equal(q.orderAlarmAudioContext, q.contexts[1]);
    assert.equal(q.notes.length, 0);
  }
});

test("a pending activation cannot unlock Queen after mute or staff lock", async () => {
  for (const gate of ["muted", "locked"]) {
    const q = queen();
    q.initialState = "suspended";
    const activation = q.enableOrderAlarm();
    if (gate === "muted") q.muteOrderAlarm();
    else q.staffLocked = true;
    q.contexts[0].resumeAudio();
    assert.equal(await activation, false);
    assert.equal(q.state.orderAlarmUnlocked, false);
    assert.equal(q.notes.length, 0);
  }
});

test("several timer ticks during suspension produce only one chime when the device wakes", async () => {
  const q = queen();
  await q.enableOrderAlarm();
  q.startOrderAlarm();
  const pattern = q.notes.length;
  const context = q.orderAlarmAudioContext;
  const { callback } = q.intervals.get(q.orderAlarmIntervalHandle);
  context.state = "suspended";
  // All resume callers finish at the same time when audio becomes available.
  const wake = context.resume();
  context.resume = () => wake;
  callback();
  callback();
  callback();
  assert.equal(q.notes.length, pattern);
  context.resumeAudio();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(q.notes.length, 2 * pattern);
  callback();
  assert.equal(q.notes.length, 3 * pattern);
});

test("a delayed ring never plays for a cleared alert, locked staff or a replaced context", async () => {
  for (const interruption of ["clear", "lock", "replace"]) {
    const q = queen();
    await q.enableOrderAlarm();
    const old = q.orderAlarmAudioContext;
    old.state = "suspended";
    q.startOrderAlarm();
    assert.equal(q.notes.length, 0);
    if (interruption === "clear") q.pending = false;
    if (interruption === "lock") q.staffLocked = true;
    q.stopOrderAlarm();
    if (interruption === "replace") {
      q.muteOrderAlarm();
      q.state.orderSoundEnabled = true;
      await q.enableOrderAlarm();
    }
    old.resumeAudio();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(q.notes.length, 0, interruption);
    assert.equal(q.intervals.size, 0, interruption);
  }
});

test("unsupported audio falls back to visual alerts without a timer", async () => {
  const q = queen();
  delete q.window.AudioContext;
  assert.equal(await q.enableOrderAlarm(), false);
  assert.equal(q.state.orderAlarmUnsupported, true);
  q.startOrderAlarm();
  assert.equal(q.contexts.length, 0);
  assert.equal(q.intervals.size, 0);
});
