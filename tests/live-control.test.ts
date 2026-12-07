/**
 * Ownership and ordering of live control: the worklet applies messages in the order they arrive,
 * to the voice they were meant for (score messages right after a body change play on the new
 * voice; a beat stop cancels a hit sent just before it), and MIDI notes held on several
 * keyboards/channels end only when the last one lets go. (Tagged releases: crates/chimera/tests/live_control.rs.)
 */
import { describe, expect, test } from "bun:test";
import { wasmModule, WasmVoice } from "./harness.ts";
import { NEUTRAL_EXPRESSION, type NoteExpression } from "../src/wasm/types.ts";
import { fromUtf8 } from "../src/wasm/wire.ts";
import type { MidiInputStatus } from "../src/ui/midi.ts";

describe("worklet ordering", () => {
  test("a note scheduled right after a body change plays on the new voice; a stop cancels what came before it", async () => {
    type Proc = { port: { onmessage: ((e: { data: unknown }) => void) | null }; process: (i: unknown, o: Float32Array[][]) => boolean };
    let Ctor: (new (o: unknown) => Proc) | null = null;
    const posted: { type: string; body?: unknown; message?: string }[] = [];
    const g = globalThis as Record<string, unknown>;
    g.sampleRate = 48000;
    g.AudioWorkletProcessor = class {
      port = { onmessage: null as unknown, postMessage: (m: { type: string }) => posted.push(m) };
    };
    g.registerProcessor = (_name: string, ctor: typeof Ctor) => (Ctor = ctor);
    await import("../src/worklet/processor.ts");
    const p = new Ctor!({ processorOptions: { module: wasmModule } });
    const send = (data: unknown) => p.port.onmessage!({ data });
    const block = () => p.process([], [[new Float32Array(128)]]);
    // the processor's engine, for inspection
    const { x, h } = p as unknown as { x: Record<string, (...a: number[]) => number> & { memory: WebAssembly.Memory }; h: number };
    const scoreSize = () => {
      x.engine_score_json(h);
      return JSON.parse(fromUtf8(new Uint8Array(x.memory.buffer, x.chimera_result_ptr(), x.chimera_result_len()))).length;
    };
    const body = () => ({ female: x.engine_body_female(h), child: x.engine_body_child(h) });
    const FEMALE = { female: 1, child: 0 }, MALE = { female: 0, child: 0 }, CHILD = { female: 0, child: 1 };

    const breath = { t0: 0, t1: 1, rampIn: 0.04, rampOut: 0.05, strength: 1, targets: { breath: 1 }, label: "breath" };
    send({ type: "body", body: FEMALE });
    send({ type: "schedule", gestures: [breath], segments: [], end: 1, id: 1, replace: false, lead: 0.006 });
    block();
    expect(body()).toEqual(FEMALE); // the new voice
    expect(posted.filter((m) => m.type === "ready").at(-1)?.body).toEqual(FEMALE);
    expect(scoreSize()).toBe(1); // holding the note

    // a beat stop sent after a hit, around a body change, still cancels that hit
    send({ type: "beat", steps: [{ id: "B" }, null, null, null], bpm: 96, playing: true });
    for (let i = 0; i < 20; i++) block();
    send({ type: "body", body: MALE });
    send({ type: "beatHit", id: "B" });
    send({ type: "beat", playing: false });
    block();
    expect(body()).toEqual(MALE);
    expect(scoreSize()).toBe(0);

    // three full-size schedules, then a stop: the stop comes after all three
    const big = Array.from({ length: 4000 }, (_, i) => ({ ...breath, t0: 1 + i * 1e-3, t1: 1.5 + i * 1e-3, label: `g${i}` }));
    send({ type: "body", body: CHILD });
    for (let k = 0; k < 3; k++) send({ type: "schedule", gestures: big, segments: [], end: 1, id: 10 + k, replace: false });
    expect(scoreSize()).toBe(12000);
    send({ type: "stopSpeech" });
    block();
    expect(scoreSize()).toBe(0);

    send({ type: "source", values: { glide: 0.005, drift: 0 } });
    send({ type: "noteExpression", expression: NEUTRAL_EXPRESSION, f0: 220 });
    send({ type: "gate", level: 1 });
    const output = new Float32Array(128);
    const pitch = () => {
      for (let i = 0; i < 20; i++) p.process([], [[output]]);
      expect(output.some((sample) => Math.abs(sample) > 1e-5)).toBe(true);
      return new Float64Array(x.memory.buffer, x.engine_telemetry(h), 16)[3];
    };
    expect(pitch()).toBeCloseTo(220, 0);
    send({ type: "noteExpression", expression: { ...NEUTRAL_EXPRESSION, bend: 12 } });
    expect(pitch()).toBeCloseTo(440, 0);
    send({ type: "noteExpression", expression: { ...NEUTRAL_EXPRESSION, bend: NaN } });
    expect(pitch()).toBeCloseTo(440, 0);
    send({ type: "noteExpression", expression: { ...NEUTRAL_EXPRESSION, bend: -12 }, f0: 660 });
    expect(pitch()).toBeCloseTo(330, 0);
    send({ type: "noteExpression", expression: NEUTRAL_EXPRESSION, f0: 220 });
    expect(pitch()).toBeCloseTo(220, 0);
    const pressure = () => {
      for (let i = 0; i < 100; i++) p.process([], [[output]]);
      return new Float64Array(x.memory.buffer, x.engine_telemetry(h), 16)[5];
    };
    expect(pressure()).toBeCloseTo(7.2, 1);
    send({ type: "noteExpression", expression: { ...NEUTRAL_EXPRESSION, pressure: 1 } });
    expect(pressure()).toBeCloseTo(12.6, 1);
    send({ type: "source", values: { pressure: 8 } });
    expect(pressure()).toBeCloseTo(14, 1);
    send({ type: "noteExpression", expression: NEUTRAL_EXPRESSION, reset: true });
    expect(pressure()).toBeCloseTo(8, 1);

    send({ type: "prepareHarmony", enabled: true });
    const prepared = p as unknown as { harmonyHandle: number; harmonyOutput: Float32Array };
    const harmony = prepared.harmonyHandle;
    const harmonyOutput = prepared.harmonyOutput;
    const telemetry = (handle: number) => new Float64Array(x.memory.buffer, x.engine_telemetry(handle), 16);
    expect(harmony).not.toBe(h);
    send({ type: "harmonyNote", contact: 7, f0: 440, expression: { bend: -12, pressure: 0.5, slide: 0.25 } });
    block();
    expect(telemetry(harmony)[3]).toBeCloseTo(220, 0); // free voice starts at pitch on the first quantum
    send({ type: "harmonyNote", contact: 7, expression: { bend: 0, pressure: 0.5, slide: 0.25 } });
    expect(pressure()).toBeCloseTo(8, 1); // attack and pressure stay on the addressed voice
    expect(telemetry(h)[3]).toBeCloseTo(220, 0);
    expect(telemetry(harmony)[3]).toBeCloseTo(440, 0);
    expect(telemetry(harmony)[5]).toBeCloseTo(11, 1);
    expect(Math.max(...output.map(Math.abs))).toBeLessThanOrEqual(1);
    expect(prepared.harmonyOutput).toBe(harmonyOutput); // reuse the mixing view in steady state
    p.process([], [[new Float32Array(95)]]);
    expect(prepared.harmonyOutput).toBe(harmonyOutput); // a different quantum still uses the same view
    x.memory.grow(1);
    send({ type: "telemetry", enabled: true });
    const rebasedOutput = prepared.harmonyOutput;
    expect(rebasedOutput).not.toBe(harmonyOutput);
    block();
    expect(prepared.harmonyOutput).toBe(rebasedOutput);

    send({ type: "harmonyNote", contact: 8, f0: 440, expression: NEUTRAL_EXPRESSION });
    send({ type: "harmonyNote", contact: 7, expression: { bend: 12, pressure: 1, slide: 1 } });
    send({ type: "harmonyRelease", contact: 7 });
    expect(pressure()).toBeCloseTo(8, 1);
    expect(telemetry(harmony)[3]).toBeCloseTo(440, 0);
    expect(telemetry(harmony)[5]).toBeCloseTo(8, 1);
    expect(telemetry(harmony)[9]).toBeCloseTo(1, 1);
    send({ type: "harmonyRelease", contact: 8 });
    block();
    const mixing = () => (p as unknown as { harmonyMix: number }).harmonyMix;
    expect(mixing()).toBeGreaterThan(0.9); // no abrupt change in output gain at key-up
    for (let i = 0; i < 46; i++) block();
    expect(mixing()).toBe(0);
    send({ type: "harmonyNote", contact: 9, f0: 440, expression: NEUTRAL_EXPRESSION });
    block();
    expect(mixing()).toBeGreaterThan(0);
    send({ type: "harmonyRelease", contact: 9, immediate: true });
    block();
    expect(mixing()).toBe(0); // the panic cuts only the extra voice, with no release tail
    expect(telemetry(h)[9]).toBeCloseTo(1, 1);
    send({ type: "prepareHarmony", enabled: false });
    block();
    expect(mixing()).toBe(0);
    const direct = new Ctor!({ processorOptions: { module: wasmModule } });
    const dormant = new Ctor!({ processorOptions: { module: wasmModule } });
    dormant.port.onmessage!({ data: { type: "prepareHarmony", enabled: true } });
    const pcm = new Float32Array(128), shadow = new Float32Array(128);
    for (const instance of [direct, dormant]) {
      instance.port.onmessage!({ data: { type: "source", values: { f0: 220, drift: 0 } } });
      instance.port.onmessage!({ data: { type: "gate", level: 1 } });
    }
    for (let i = 0; i < 24; i++) {
      direct.process([], [[pcm]]);
      dormant.process([], [[shadow]]);
      expect(shadow).toEqual(pcm); // preparing a lane cannot change the single-note PCM
    }

    send({ type: "prepareHarmony", enabled: true });
    send({ type: "gate", level: 0 });
    const gestures = (tag: number, f0: number) => [
      { label: "breath", t0: 0.035, t1: 30, rampIn: 0.03, rampOut: 0.07, strength: 1, tag, targets: { breath: 1 } },
      { label: "pitch", t0: 0.065, t1: 30, rampIn: 0.06, rampOut: 0.06, strength: 6, tag: tag + 1, targets: { f0 } },
    ];
    send({ type: "schedule", id: 1000, replace: true, segments: [], end: 30, lead: 0.006,
      harmonyAnchor: { tag: 70, nucleus: 0.065 }, gestures: gestures(70, 220) });
    for (let i = 0; i < 18; i++) block(); // second physical contact follows in 48 ms
    send({ type: "singHarmonyNote", contact: 10, f0: 330, expression: NEUTRAL_EXPRESSION,
      gestures: gestures(72, 330), tag: 72, anchorTag: 70, nucleus: 0.065 });
    const phase = p as unknown as { harmonyStartFrame: number; harmonyAnchor: { frame: number } };
    expect(phase.harmonyStartFrame).toBe(phase.harmonyAnchor.frame);
    for (let i = 0; i < 90; i++) block();
    expect(telemetry(h)[3]).toBeCloseTo(220, 0);
    expect(telemetry(harmony)[3]).toBeCloseTo(330, 0);
    expect(telemetry(harmony)[9]).toBeGreaterThan(0.8);
    send({ type: "harmonyNote", contact: 10, expression: { ...NEUTRAL_EXPRESSION, bend: -7 } });
    send({ type: "noteExpression", expression: { ...NEUTRAL_EXPRESSION, bend: 7 } });
    for (let i = 0; i < 95; i++) block();
    expect(telemetry(h)[3]).toBeCloseTo(329.63, 0);
    expect(telemetry(harmony)[3]).toBeCloseTo(220.25, 0);
    send({ type: "harmonyRelease", contact: 10 });
    for (let i = 0; i < 48; i++) block();
    expect(mixing()).toBe(0);
    expect(telemetry(h)[9]).toBeGreaterThan(0.8);

    const phrase = (quanta: number[], withHarmony: boolean) => {
      const voice = new Ctor!({ processorOptions: { module: wasmModule } });
      const message = (data: unknown) => voice.port.onmessage!({ data });
      if (withHarmony) message({ type: "prepareHarmony", enabled: true });
      message({ type: "source", values: { f0: 220, drift: 0 } });
      message({ type: "gate", level: 1 });
      const warm = new Float32Array(128);
      for (let i = 0; i < 42; i++) voice.process([], [[warm]]);
      message({ type: "schedule", id: 7, replace: true, segments: [], end: 30, lead: 0,
        harmonyAnchor: { tag: 80, nucleus: 96.25 / 48000 }, gestures: gestures(80, 220) });
      if (withHarmony) {
        message({ type: "singHarmonyNote", contact: 16, f0: 330, expression: NEUTRAL_EXPRESSION,
          gestures: gestures(82, 330), tag: 82, anchorTag: 80, nucleus: 0.065 });
      }
      const samples = quanta.flatMap((length) => {
        const frames = new Float32Array(length);
        voice.process([], [[frames]]);
        return Array.from(frames);
      });
      return { samples, mix: (voice as unknown as { harmonyMix: number }).harmonyMix };
    };
    const wet = phrase([128, 128], true);
    const dry = phrase([128, 128], false);
    const splitWet = phrase([35, 57, 39, 125], true);
    const splitDry = phrase([35, 57, 39, 125], false);
    expect(wet.samples.findIndex((sample, i) => sample !== dry.samples[i])).toBe(97);
    expect(splitWet.samples.findIndex((sample, i) => sample !== splitDry.samples[i])).toBe(97);
    expect(wet.mix).toBe(splitWet.mix);

    // A zone panic can leave an independent harmony sounding. Cut only the primary, even if
    // its articulators are still moving, and let a later strike sound through the same graph.
    send({ type: "harmonyNote", contact: 17, f0: 330, expression: NEUTRAL_EXPRESSION });
    for (let i = 0; i < 30; i++) block();
    const clock = x.engine_clock(h);
    send({ type: "silencePrimary" });
    p.process([], [[output]]);
    expect(x.engine_clock(h)).toBeGreaterThan(clock);
    expect(Array.from(output)).toEqual(Array.from(prepared.harmonyOutput.slice(0, 128), (sample) => Math.fround(sample / 2)));
    expect(output.some((sample) => Math.abs(sample) > 1e-5)).toBe(true);
    expect(telemetry(harmony)[3]).toBeCloseTo(330, 0);
    expect(telemetry(h)[5]).toBe(0);
    send({ type: "harmonyRelease", contact: 17, immediate: true });
    p.process([], [[output]]);
    expect(output.every((sample) => sample === 0)).toBe(true);
    send({ type: "noteExpression", expression: NEUTRAL_EXPRESSION, f0: 440, snap: true });
    send({ type: "gate", level: 1 });
    expect(pitch()).toBeCloseTo(440, 0);
    send({ type: "silencePrimary" });
    send({ type: "schedule", id: 17, gestures: gestures(90, 330), segments: [], end: 30, lead: 0.006, replace: true });
    for (let i = 0; i < 80; i++) p.process([], [[output]]);
    expect(output.some((sample) => Math.abs(sample) > 1e-5)).toBe(true);
    expect(telemetry(h)[3]).toBeCloseTo(330, 0);
    expect(posted.filter((m) => m.type === "error")).toEqual([]);
  });
});

test("the note expression glide follows render samples and changes brightness without changing pressure", () => {
  const setup = () => {
    const voice = new WasmVoice();
    voice.setSource({ f0: 220, drift: 0 });
    voice.setGate(1);
    voice.render(6000);
    return voice;
  };
  const direct = setup(), uneven = setup(), plain = setup();
  const colored = { ...NEUTRAL_EXPRESSION, slide: 0.6 };
  direct.noteExpression(colored);
  uneven.noteExpression(colored);
  const a = direct.render(1024);
  const b = [...uneven.render(73), ...uneven.render(7), ...uneven.render(944)];
  expect(Array.from(a)).toEqual(b);
  expect(Array.from(a)).not.toEqual(Array.from(plain.render(1024)));
  expect(direct.state().pressure).toBeCloseTo(plain.state().pressure, 8);
});

describe("MIDI ownership", () => {
  type Listener = ((e: { data: Uint8Array }) => void) | null;
  function fakeMidi() {
    const inputs = new Map<string, { id: string; name: string; state: string; onmidimessage: Listener }>();
    const access = { inputs, onstatechange: null as null | (() => void) };
    let resolve!: (a: typeof access) => void;
    let reject!: (error: Error) => void;
    let requests = 0;
    Object.defineProperty(globalThis.navigator, "requestMIDIAccess", {
      configurable: true,
      value: () => {
        requests++;
        return new Promise((r, j) => { resolve = r; reject = j; });
      },
    });
    const plug = (id: string) => inputs.set(id, { id, name: id, state: "connected", onmidimessage: null });
    const msg = (id: string, ...bytes: number[]) => inputs.get(id)!.onmidimessage?.({ data: Uint8Array.from(bytes) });
    const rpn = (id: string, ch: number, parameter: number, data: number, cents?: number) => {
      msg(id, 0xb0 | ch, 101, 0);
      msg(id, 0xb0 | ch, 100, parameter);
      msg(id, 0xb0 | ch, 6, data);
      if (cents !== undefined) msg(id, 0xb0 | ch, 38, cents);
      msg(id, 0xb0 | ch, 101, 127);
      msg(id, 0xb0 | ch, 100, 127);
    };
    return { access, plug, msg, rpn, grant: () => resolve(access), deny: () => reject(new Error("denied")), requests: () => requests };
  }

  test("one note per pitch across keyboards and channels; unplugging releases; disconnect cancels a pending request", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("A");
    f.plug("B");
    const log: string[] = [];
    let names: string[] = [];
    const h = {
      noteOn: (n: number) => log.push(`on ${n}`),
      noteOff: (n: number) => log.push(`off ${n}`),
      inputs: (x: MidiInputStatus[]) => (names = x.map(({ name }) => name)),
    };
    const c = midi.connectMidi(h);
    void midi.connectMidi(h); // a second click while the browser is asking
    expect(f.requests()).toBe(1);
    f.grant();
    await c;
    expect(names).toEqual(["A", "B"]);
    f.msg("A", 0x90, 60, 100); // A holds C4
    f.msg("B", 0x90, 60, 90); // B holds C4 too
    f.msg("A", 0x91, 60, 80); // and A again, on channel 2
    f.msg("A", 0x80, 60, 0);
    f.msg("A", 0x91, 60, 0); // note-on with velocity 0 = note-off
    expect(log).toEqual(["on 60"]); // B still holds it
    f.msg("B", 0x90, 64, 70);
    f.access.inputs.delete("B"); // B unplugged
    f.access.onstatechange!();
    expect(log).toEqual(["on 60", "on 64", "off 60", "off 64"]);
    midi.disconnectMidi();

    // disconnect while the browser is still asking: the late grant must not connect
    const g2 = fakeMidi();
    g2.plug("C");
    let late: MidiInputStatus[] | null = null;
    const pending = midi.connectMidi({ ...h, inputs: (x) => (late = x) });
    midi.disconnectMidi();
    g2.grant();
    await pending;
    expect(late).toBeNull();
    expect(g2.access.inputs.get("C")!.onmidimessage).toBeNull();
  });

  test("a denial from a cancelled connection cannot reject a newer request", async () => {
    const midi = await import("../src/ui/midi.ts");
    const old = fakeMidi();
    const inputs: MidiInputStatus[][] = [];
    const handlers = { noteOn: () => {}, noteOff: () => {}, inputs: (value: MidiInputStatus[]) => inputs.push(value) };
    const abandoned = midi.connectMidi(handlers);
    midi.disconnectMidi();

    const newer = fakeMidi();
    newer.plug("next input");
    const next = midi.connectMidi(handlers);
    old.deny();
    await abandoned;
    expect(inputs).toEqual([]);
    newer.grant();
    await next;
    expect(inputs.at(-1)?.map(({ id }) => id)).toEqual(["next input"]);
    midi.disconnectMidi();

    const current = fakeMidi();
    const denied = midi.connectMidi(handlers);
    current.deny();
    await expect(denied).rejects.toThrow("denied");
    midi.disconnectMidi();
  });

  test("a fallback is per input, respects manager damper and yields atomically to the first valid announcement", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    const id = "fallback A";
    f.plug(id);
    f.plug("fallback B");
    let inputs: MidiInputStatus[] = [];
    const starts = new Map<number, number>();
    const bends = new Map<number, number>();
    const stops: number[] = [];
    const pending = midi.connectMidi({
      noteOn: (note, _velocity, { bend }) => starts.set(note, bend),
      noteOff: (note) => stops.push(note),
      expression: (note, { bend }) => bends.set(note, bend),
      damperEnabled: () => true,
      inputs: (value) => (inputs = value),
    });
    f.grant();
    await pending;
    try {
      f.msg(id, 0xe1, 0, 96);
      f.msg(id, 0x91, 59, 96);
      expect(starts.get(59)).toBe(1); // ordinary channel, unless the user opts in
      expect(inputs.map(({ fallback }) => fallback)).toEqual(["auto", "auto"]);
      midi.setMidiMpeFallback(id, "lower");
      expect(stops).toEqual([59]);
      expect(inputs.map(({ fallback }) => fallback)).toEqual(["lower", "auto"]);

      f.msg(id, 0xe0, 0, 96);
      f.msg(id, 0xe1, 0, 96);
      f.msg(id, 0x91, 60, 96);
      f.msg(id, 0x95, 61, 96);
      f.msg(id, 0x91, 62, 96);
      f.msg("fallback B", 0xe1, 0, 96);
      f.msg("fallback B", 0x91, 63, 96);
      expect(starts.get(60)).toBe(25);
      expect(starts.get(63)).toBe(1);
      f.msg(id, 0xb0, 64, 127);
      f.msg(id, 0xb1, 64, 127); // ignored: manager alone owns the pedal
      f.msg(id, 0x81, 62, 0);
      expect(stops).toEqual([59]);
      f.msg(id, 0xb0, 64, 0);
      expect(stops).toEqual([59, 62]);

      f.rpn(id, 0, 6, 16); // out of range
      f.rpn(id, 1, 6, 2); // member channel
      expect(inputs[0].deviceZone).toBeUndefined();
      f.rpn(id, 1, 0, 12);
      expect(bends.get(60)).toBe(7);
      f.rpn(id, 0, 6, 2);
      expect(inputs[0].deviceZone).toEqual({ lower: 2, upper: 0 });
      expect(stops).toEqual([59, 62, 61]); // channel 2 and the independent keyboard keep their notes
      expect(bends.get(60)).toBe(25); // the announcement restored the specified default range
      midi.setMidiMpeFallback(id, "upper");
      expect(inputs[0].fallback).toBe("lower");
      f.rpn(id, 0, 6, 0);
      expect(inputs[0].deviceZone).toEqual({ lower: 0, upper: 0 });
      expect(stops).toEqual([59, 62, 61, 60]);
      f.msg(id, 0xe1, 0, 96);
      f.msg(id, 0x91, 64, 96);
      expect(starts.get(64)).toBe(1);
    } finally {
      // Replug to observe the fallback again, then clear the page's test preference.
      f.plug(id);
      f.access.onstatechange!();
      midi.setMidiMpeFallback(id, "auto");
      midi.disconnectMidi();
    }
  });

  test("upper fallback follows a reconnected input and is suspended outside Play and Sing", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    const id = "upper fallback";
    f.plug(id);
    let inputs: MidiInputStatus[] = [];
    const starts = new Map<number, number>();
    const stops: number[] = [];
    const pending = midi.connectMidi({
      noteOn: (note, _velocity, { bend }) => starts.set(note, bend),
      noteOff: (note) => stops.push(note),
      inputs: (value) => (inputs = value),
    });
    f.grant();
    await pending;
    try {
      midi.setMidiMpeFallback(id, "upper");
      f.msg(id, 0xef, 0, 96);
      f.msg(id, 0xee, 0, 96);
      f.msg(id, 0x9e, 67, 96);
      expect(starts.get(67)).toBe(25);
      const late = f.access.inputs.get(id)!.onmidimessage!;
      f.plug(id);
      f.access.onstatechange!();
      late({ data: Uint8Array.of(0x9e, 68, 96) });
      expect(starts.has(68)).toBe(false);
      expect(stops).toEqual([67]);
      expect(inputs[0].fallback).toBe("upper");
      f.msg(id, 0xee, 0, 96);
      f.msg(id, 0x9e, 69, 96);
      expect(starts.get(69)).toBe(24); // the old manager control was reset on reconnect

      midi.discardMidiNotes(); // mode switch clears notes before changing the protocol fallback
      midi.setMidiMpeFallbacksEnabled(false);
      f.msg(id, 0xef, 0, 96);
      f.msg(id, 0xee, 0, 96);
      f.msg(id, 0x9e, 70, 96);
      expect(starts.get(70)).toBe(1);
      f.msg(id, 0xbf, 120, 0);
      expect(stops).toEqual([67]);
      f.msg(id, 0x8e, 70, 0);
      expect(stops).toEqual([67, 70]);

      midi.setMidiMpeFallbacksEnabled(true);
      f.msg(id, 0xee, 0, 96);
      f.msg(id, 0x9e, 71, 96);
      expect(starts.get(71)).toBe(24);
      f.rpn(id, 0, 6, 1); // an announcement for the opposite side replaces the whole fallback
      expect(inputs[0].deviceZone).toEqual({ lower: 1, upper: 0 });
      expect(stops).toEqual([67, 70, 71]);
    } finally {
      midi.setMidiMpeFallbacksEnabled(true);
      f.plug(id);
      f.access.onstatechange!();
      midi.setMidiMpeFallback(id, "auto");
      midi.disconnectMidi();
    }
  });

  test("opt-in harmony tracks exact unison contacts, freezes a sustained finger and retires safely", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("duet");
    f.plug("ordinary");
    f.plug("upper duet");
    let useHarmony = true;
    const main: unknown[][] = [];
    const harmony: import("../src/ui/midi.ts").MidiHarmonyEvent[] = [];
    const pending = midi.connectMidi({
      noteOn: (note, _velocity, expression) => main.push(["on", note, expression]),
      noteOff: (note) => main.push(["off", note]),
      expression: (note, expression) => main.push(["expression", note, expression]),
      harmonyPolicy: () => useHarmony ? "play" : undefined,
      harmony: (event) => harmony.push(event),
      damperEnabled: () => true,
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("duet", 0, 6, 3);
      f.rpn("upper duet", 15, 6, 1);
      f.msg("duet", 0xe1, 0, 72);
      f.msg("duet", 0xe2, 0, 56);
      f.msg("duet", 0xb2, 74, 30);
      f.msg("duet", 0x91, 60, 96);
      f.msg("duet", 0x92, 60, 96);
      const first = harmony[0].contact;
      expect(main).toEqual([["on", 60, { ...NEUTRAL_EXPRESSION, bend: 6 }]]);
      expect(harmony).toEqual([{ type: "strike", contact: first, note: 60, velocity: 96, expression: { ...NEUTRAL_EXPRESSION, bend: -6 } }]);
      f.msg("duet", 0xe0, 0, 96);
      expect(main.at(-1)).toEqual(["expression", 60, { ...NEUTRAL_EXPRESSION, bend: 7 }]);
      expect(harmony.at(-1)).toEqual({ type: "expression", contact: first, expression: { ...NEUTRAL_EXPRESSION, bend: -5 } });
      f.msg("duet", 0xd2, 40);
      f.msg("duet", 0xb2, 74, 62);
      expect(harmony.at(-1)).toEqual({ type: "expression", contact: first, expression: { bend: -5, pressure: 40 / 127, slide: 32 / 127 } });
      expect(main.length).toBe(2);

      f.msg("duet", 0x91, 60, 0);
      expect(main.at(-1)).toEqual(["off", 60]);
      expect(harmony.at(-1)?.type).toBe("expression");
      f.msg("duet", 0xb0, 64, 127);
      f.msg("duet", 0x82, 60, 0);
      const frozen = harmony.length;
      f.msg("duet", 0xe2, 0, 72);
      f.msg("duet", 0xd2, 0);
      expect(harmony.length).toBe(frozen);
      f.msg("duet", 0x92, 60, 96);
      const restrike = harmony.at(-1)!;
      expect(restrike.contact).not.toBe(first);
      expect(restrike).toEqual({ type: "strike", contact: restrike.contact, note: 60, velocity: 96, expression: { ...NEUTRAL_EXPRESSION, bend: 7 } });
      f.msg("ordinary", 0x90, 60, 96);
      expect(main.at(-1)).toEqual(["on", 60, NEUTRAL_EXPRESSION]);
      f.msg("duet", 0x82, 60, 0);
      f.msg("duet", 0xb1, 64, 127);
      f.msg("duet", 0xb0, 64, 0);
      expect(harmony.at(-1)).toEqual({ type: "release", contact: restrike.contact, immediate: undefined });
      expect(main.at(-1)).toEqual(["on", 60, NEUTRAL_EXPRESSION]);

      f.msg("duet", 0x91, 61, 96);
      f.msg("duet", 0x92, 62, 96);
      const last = harmony.at(-1)!;
      expect(last.type).toBe("strike");
      midi.discardMidiNotes();
      expect(harmony.at(-1)).toEqual({ type: "release", contact: last.contact, immediate: true });

      f.msg("duet", 0x91, 61, 96);
      f.msg("upper duet", 0x9e, 61, 96);
      const upper = harmony.at(-1)!;
      expect(upper.type).toBe("strike");
      const late = f.access.inputs.get("upper duet")!.onmidimessage!;
      f.plug("upper duet");
      f.access.onstatechange!();
      expect(harmony.at(-1)).toEqual({ type: "release", contact: upper.contact, immediate: undefined });
      expect(main.at(-1)?.slice(0, 2)).toEqual(["on", 61]);
      late({ data: Uint8Array.of(0x9e, 61, 96) });
      expect(harmony.at(-1)?.type).toBe("release");
      midi.discardMidiNotes();

      useHarmony = false;
      f.msg("duet", 0x91, 61, 96);
      f.msg("duet", 0x92, 62, 96);
      expect(main.slice(-2).map((event) => event.slice(0, 2))).toEqual([["on", 61], ["on", 62]]);
      expect(harmony.at(-1)?.type).toBe("release");
    } finally {
      midi.disconnectMidi();
    }
  });

  test("pitch follows the owning port, channel and manager, including when two inputs hold one note", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("A");
    f.plug("B");
    const notes: unknown[][] = [];
    const pending = midi.connectMidi({
      noteOn: (note, velocity, { bend }) => notes.push(["on", note, velocity, bend]),
      noteOff: (note) => notes.push(["off", note]),
      expression: (note, { bend }) => notes.push(["bend", note, bend]),
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("A", 0, 6, 2); // lower zone, two members
      f.rpn("A", 1, 0, 12, 50);
      f.msg("A", 0xe0, 0, 96); // manager +1
      f.msg("A", 0xe1, 0, 96); // member +6.25
      f.msg("A", 0x91, 60, 100);
      f.msg("A", 0xe2, 0, 32); // another member
      f.msg("A", 0xb1, 6, 99); // unselected RPN
      f.msg("B", 0x91, 60, 80);
      f.msg("B", 0xe1, 0, 32); // ordinary channel, −1 while waiting
      expect(notes).toEqual([["on", 60, 100, 7.25]]);

      f.msg("A", 0x91, 60, 0);
      f.msg("B", 0xb1, 121, 0);
      f.msg("B", 0xb1, 123, 0);
      expect(notes).toEqual([["on", 60, 100, 7.25], ["bend", 60, -1], ["bend", 60, 0], ["off", 60]]);

      f.rpn("B", 15, 6, 2); // upper zone, two members
      f.msg("B", 0xef, 0, 96);
      f.msg("B", 0xee, 0, 32);
      f.msg("B", 0x9e, 64, 96);
      expect(notes.at(-1)).toEqual(["on", 64, 96, -23]);
      const late = f.access.inputs.get("B")!.onmidimessage!;
      f.plug("B"); // reconnected port, same ID
      f.access.onstatechange!();
      late({ data: Uint8Array.of(0x9e, 61, 96) });
      expect(notes.at(-1)).toEqual(["off", 64]);
      f.msg("B", 0x9e, 64, 96);
      expect(notes.at(-1)).toEqual(["on", 64, 96, 0]);
    } finally {
      midi.disconnectMidi();
    }
  });

  test("MPE zone reconfiguration, bend ranges, and All Sound Off respect the zone", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("A");
    f.plug("B");
    const starts: [number, number][] = [];
    const bends = new Map<number, number>();
    const stops: number[] = [];
    const pending = midi.connectMidi({
      noteOn: (note, _velocity, { bend }) => starts.push([note, bend]),
      noteOff: (note) => stops.push(note),
      expression: (note, { bend }) => bends.set(note, bend),
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("A", 0, 6, 2);
      f.rpn("A", 15, 6, 2);
      f.rpn("A", 15, 0, 8);
      f.rpn("A", 14, 0, 24); // propagate to the other upper member, never its manager
      f.msg("A", 0xef, 0, 96);
      f.msg("A", 0xed, 0, 96);
      f.msg("A", 0xee, 0, 96);
      f.msg("A", 0x9d, 64, 96);
      f.msg("A", 0x9e, 65, 96);
      f.msg("A", 0x9f, 66, 96);
      f.msg("A", 0x95, 67, 96); // ordinary channel
      f.msg("B", 0x91, 68, 96);
      f.msg("A", 0x90, 59, 96);
      f.msg("A", 0x91, 60, 96);
      f.msg("A", 0x92, 61, 96);
      expect(starts.slice(0, 3)).toEqual([[64, 16], [65, 16], [66, 4]]);
      f.rpn("A", 0, 6, 16); // reserved count does not resize or reset either zone
      expect(stops).toEqual([]);
      expect(bends.size).toBe(0);

      f.msg("A", 0xb0, 120, 0);
      expect(stops).toEqual([59, 60, 61]);
      f.rpn("A", 15, 6, 2); // repeated config restores both bend ranges without lifting notes
      expect(stops).toEqual([59, 60, 61]);
      expect([bends.get(64), bends.get(65), bends.get(66)]).toEqual([25, 25, 1]);

      f.rpn("A", 15, 6, 1); // channel 14 leaves the upper zone
      expect(stops).toEqual([59, 60, 61, 64]);
      f.msg("A", 0x9d, 64, 96);
      expect(starts.at(-1)).toEqual([64, 0]);
      f.msg("A", 0xb5, 120, 0); // ordinary channel is still local
      expect(stops).toEqual([59, 60, 61, 64, 67]);
      f.msg("A", 0xbf, 120, 0);
      expect(stops).toEqual([59, 60, 61, 64, 67, 65, 66]);
      f.msg("B", 0x81, 68, 0);
      f.msg("A", 0x8d, 64, 0);
      expect(stops.slice(-2)).toEqual([68, 64]);
    } finally {
      midi.disconnectMidi();
    }
  });

  test("All Sounds Off ignores MPE members and retires the matching zone's harmony immediately", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("panic fixture");
    f.plug("ordinary fixture");
    const stopped: number[] = [];
    const cut: (readonly number[])[] = [];
    const harmony: import("../src/ui/midi.ts").MidiHarmonyEvent[] = [];
    const ready = midi.connectMidi({
      noteOn: () => {}, noteOff: (note) => stopped.push(note), inputs: () => {},
      zoneSoundOff: (notes) => cut.push(notes),
      harmonyPolicy: () => "play", harmony: (event) => harmony.push(event),
    });
    f.grant();
    await ready;
    try {
      f.rpn("panic fixture", 0, 6, 2);
      f.rpn("panic fixture", 15, 6, 2);
      f.msg("panic fixture", 0x91, 60, 96);
      f.msg("panic fixture", 0x92, 60, 96);
      f.msg("panic fixture", 0x9e, 61, 96);
      f.msg("panic fixture", 0x9d, 65, 96);
      f.msg("ordinary fixture", 0x91, 60, 96); // a co-owner on a different port
      f.msg("ordinary fixture", 0x93, 62, 96);
      const extra = harmony[0].contact;
      expect(harmony[0].type).toBe("strike");

      f.msg("panic fixture", 0xb2, 120, 0); // the extra voice's own channel cannot panic the zone
      f.msg("panic fixture", 0xb1, 120, 0);
      expect(harmony).toHaveLength(1);
      expect(stopped).toEqual([]);
      f.msg("panic fixture", 0xb0, 120, 0);
      expect(harmony.at(-1)).toEqual({ type: "release", contact: extra, immediate: true });
      expect(stopped).toEqual([]);
      expect(cut).toEqual([[]]); // panic has a zone identity even with no lost primary pitch
      f.msg("panic fixture", 0xbf, 120, 0);
      expect(stopped).toEqual([]);
      expect(cut).toEqual([[], [61, 65]]);
      f.msg("ordinary fixture", 0xb1, 120, 0);
      expect(stopped).toEqual([60]);
      f.msg("ordinary fixture", 0x83, 62, 0);
      expect(stopped).toEqual([60, 62]);
    } finally {
      midi.disconnectMidi();
    }
  });

  test("channel pressure combines with the manager and slide follows each contact's landing", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("lower");
    f.plug("upper");
    const presses: number[] = [];
    const updates = new Map<number, NoteExpression>();
    const released: number[] = [];
    const pending = midi.connectMidi({
      noteOn: (note, _velocity, values) => {
        presses.push(note);
        updates.set(note, values);
      },
      noteOff: (note) => released.push(note),
      expression: (note, values) => updates.set(note, values),
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("lower", 0, 6, 2);
      f.rpn("upper", 15, 6, 2);
      f.msg("lower", 0xd0, 40);
      f.msg("lower", 0xd1, 30);
      f.msg("lower", 0xb1, 74, 33);
      f.msg("lower", 0x91, 60, 96);
      expect(updates.get(60)).toEqual({ bend: 0, pressure: 70 / 127, slide: 0 });
      f.msg("lower", 0xd2, 127);
      f.msg("lower", 0xd1, 127, 0); // a malformed channel pressure has three bytes
      expect(updates.get(60)?.pressure).toBe(70 / 127);
      f.msg("lower", 0xb1, 74, 97);
      f.msg("lower", 0xb0, 74, 96);
      f.msg("lower", 0xd0, 127);
      expect(updates.get(60)).toEqual({ bend: 0, pressure: 1, slide: 96 / 127 });

      f.msg("upper", 0xbe, 74, 38);
      f.msg("upper", 0xde, 20);
      f.msg("upper", 0xdf, 10);
      f.msg("upper", 0x9e, 60, 96);
      f.msg("upper", 0xbe, 74, 55);
      f.msg("lower", 0x81, 60, 0);
      expect(presses).toEqual([60]);
      expect(released).toEqual([]);
      expect(updates.get(60)).toEqual({ bend: 0, pressure: 30 / 127, slide: 17 / 127 });
      f.msg("upper", 0xbf, 121, 0);
      expect(updates.get(60)).toEqual(NEUTRAL_EXPRESSION);
      f.msg("upper", 0x8e, 60, 0);
      expect(released).toEqual([60]);
      f.msg("upper", 0xde, 127); // no longer changes the released contact
      expect(updates.get(60)).toEqual(NEUTRAL_EXPRESSION);

      f.msg("upper", 0xd5, 44); // regular channel pressure without a zone
      f.msg("upper", 0xb5, 74, 127);
      f.msg("upper", 0x95, 65, 96);
      expect(updates.get(65)).toEqual({ bend: 0, pressure: 44 / 127, slide: 0 });
    } finally {
      midi.disconnectMidi();
    }
  });

  test("damper freezes a released MPE finger while channel reuse and same-pitch handoff stay independent", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("MPE");
    f.plug("keys");
    const strikes: number[] = [];
    const releases: number[] = [];
    const expression = new Map<number, NoteExpression>();
    const pending = midi.connectMidi({
      damperEnabled: () => true,
      noteOn: (note, _velocity, values) => {
        strikes.push(note);
        expression.set(note, values);
      },
      noteOff: (note) => releases.push(note),
      expression: (note, values) => expression.set(note, values),
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("MPE", 0, 6, 2);
      f.msg("MPE", 0xe1, 0, 96);
      f.msg("MPE", 0xd1, 30);
      f.msg("MPE", 0xb1, 74, 32);
      f.msg("MPE", 0x91, 60, 96);
      f.msg("MPE", 0xb1, 74, 48);
      f.msg("MPE", 0xb0, 64, 64);
      f.msg("MPE", 0x81, 60, 0);
      expect(releases).toEqual([]);
      expect(expression.get(60)).toEqual({ bend: 24, pressure: 30 / 127, slide: 16 / 127 });

      f.msg("MPE", 0xe1, 0, 32);
      f.msg("MPE", 0xd1, 80);
      f.msg("MPE", 0xb1, 74, 96);
      f.msg("MPE", 0x91, 62, 96); // reuse the same member channel for a new physical note
      expect(expression.get(62)).toEqual({ bend: -24, pressure: 80 / 127, slide: 0 });
      expect(expression.get(60)).toEqual({ bend: 24, pressure: 30 / 127, slide: 16 / 127 });
      f.msg("MPE", 0xe0, 0, 96);
      f.msg("MPE", 0xd0, 16);
      f.msg("MPE", 0xb0, 74, 80);
      expect(expression.get(60)).toEqual({ bend: 25, pressure: 46 / 127, slide: 32 / 127 });

      f.msg("keys", 0x90, 60, 96); // a physical contact takes precedence over the sustained owner
      expect(strikes).toEqual([60, 62]);
      expect(expression.get(60)).toEqual(NEUTRAL_EXPRESSION);
      f.msg("MPE", 0x91, 60, 96); // rearms the MPE contact underneath the first physical owner
      expect(expression.get(60)).toEqual(NEUTRAL_EXPRESSION);
      f.msg("keys", 0x80, 60, 0);
      expect(expression.get(60)).toEqual({ bend: -23, pressure: 96 / 127, slide: 16 / 127 });
      expect(strikes).toEqual([60, 62]);
      expect(releases).toEqual([]);

      f.msg("MPE", 0x91, 60, 0); // velocity-zero release is sustained too
      f.msg("MPE", 0xb0, 64, 63);
      expect(releases).toEqual([60]);
      f.msg("MPE", 0x81, 62, 0);
      expect(releases).toEqual([60, 62]);
    } finally {
      midi.disconnectMidi();
    }
  });

  test("damper is scoped to its port, zone and channel and distinguishes pedal-up, reset and panic", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("A");
    f.plug("B");
    let useDamper = true;
    const released: number[] = [];
    const pending = midi.connectMidi({
      damperEnabled: () => useDamper,
      noteOn: () => {},
      noteOff: (note) => released.push(note),
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("A", 0, 6, 2);
      f.rpn("A", 15, 6, 2);
      f.msg("A", 0xb0, 64, 127);
      f.msg("A", 0xb1, 64, 127);
      f.msg("A", 0xbf, 64, 127);
      f.msg("A", 0x91, 60, 96);
      f.msg("A", 0x92, 61, 96);
      f.msg("A", 0x9e, 62, 96);
      f.msg("A", 0x95, 63, 96);
      f.msg("B", 0x91, 64, 96);
      f.msg("A", 0x81, 60, 0);
      f.msg("A", 0xb2, 123, 0);
      f.msg("A", 0x8e, 62, 0);
      f.msg("A", 0x85, 63, 0);
      f.msg("B", 0x81, 64, 0);
      expect(released).toEqual([63, 64]);
      f.msg("A", 0xb0, 64, 0);
      expect(released).toEqual([63, 64, 60, 61]); // the injected member CC64 cannot override manager pedal-up
      f.msg("A", 0xb1, 64, 0);
      expect(released).toEqual([63, 64, 60, 61]);

      f.msg("A", 0x9e, 65, 96);
      f.msg("A", 0xbf, 121, 0);
      expect(released.at(-1)).toBe(62); // controller reset lifts the pedal, not the pressed key
      f.msg("A", 0x8e, 65, 0);
      expect(released.at(-1)).toBe(65);

      f.msg("A", 0xb0, 64, 127);
      f.msg("A", 0x92, 66, 96);
      f.msg("A", 0x82, 66, 0);
      f.msg("A", 0xb0, 120, 0);
      expect(released.at(-1)).toBe(66);

      f.msg("A", 0x91, 67, 96);
      f.msg("A", 0x81, 67, 0);
      f.msg("B", 0x91, 68, 96);
      f.access.inputs.delete("A");
      f.access.onstatechange!();
      expect(released.at(-1)).toBe(67);
      f.msg("B", 0x81, 68, 0);
      expect(released.at(-1)).toBe(68);

      useDamper = false;
      f.msg("B", 0xb1, 64, 127);
      f.msg("B", 0x91, 69, 96);
      f.msg("B", 0x81, 69, 0);
      expect(released.at(-1)).toBe(69);
    } finally {
      midi.disconnectMidi();
    }
  });

  test("manager All Notes Off releases its zone without retriggering a surviving same-pitch contact", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("dual zone");
    f.plug("other input");
    const starts: number[] = [];
    const releases: number[] = [];
    const bends = new Map<number, number>();
    const pending = midi.connectMidi({
      noteOn: (note) => starts.push(note),
      noteOff: (note) => releases.push(note),
      expression: (note, { bend }) => bends.set(note, bend),
      inputs: () => {},
    });
    f.grant();
    await pending;
    try {
      f.rpn("dual zone", 0, 6, 2);
      f.rpn("dual zone", 15, 6, 2);
      f.msg("dual zone", 0x91, 60, 96);
      f.msg("dual zone", 0x92, 62, 96);
      f.msg("dual zone", 0x90, 63, 96);
      f.msg("dual zone", 0x9e, 64, 96);
      f.msg("dual zone", 0x95, 65, 96);
      f.msg("other input", 0xe1, 0, 96);
      f.msg("other input", 0x91, 60, 96);

      f.msg("dual zone", 0xb0, 123, 0);
      expect(releases).toEqual([62, 63]);
      expect(bends.get(60)).toBe(1);
      expect(starts).toEqual([60, 62, 63, 64, 65]);
      f.msg("dual zone", 0x81, 60, 0);
      f.msg("dual zone", 0x82, 62, 0);
      f.msg("dual zone", 0xbf, 123, 0);
      f.msg("dual zone", 0xb5, 123, 0);
      f.msg("other input", 0x81, 60, 0);
      expect(releases).toEqual([62, 63, 64, 65, 60]);
    } finally {
      midi.disconnectMidi();
    }
  });

  test("manager All Notes Off holds both bent voices under damper and releases them normally on lift", async () => {
    const midi = await import("../src/ui/midi.ts");
    const f = fakeMidi();
    f.plug("controller");
    const releases: number[] = [];
    const bends = new Map<number, number>();
    const harmony: import("../src/ui/midi.ts").MidiHarmonyEvent[] = [];
    const pending = midi.connectMidi({
      noteOn: () => {},
      noteOff: (note) => releases.push(note),
      expression: (note, { bend }) => bends.set(note, bend),
      inputs: () => {},
      harmonyPolicy: () => "play",
      harmony: (event) => harmony.push(event),
      damperEnabled: () => true,
    });
    f.grant();
    await pending;
    try {
      f.rpn("controller", 0, 6, 2);
      f.rpn("controller", 15, 6, 2);
      f.msg("controller", 0x91, 60, 96);
      f.msg("controller", 0x92, 64, 96);
      f.msg("controller", 0x9e, 71, 96);
      const extra = harmony[0]?.contact;
      expect(harmony[0]).toMatchObject({ type: "strike", note: 64 });
      f.msg("controller", 0xe1, 0, 96); // +24 semitones on the first finger
      f.msg("controller", 0xe2, 0, 32); // -24 semitones on the second
      f.msg("controller", 0xb0, 64, 127);
      f.msg("controller", 0xb0, 123, 0);
      f.msg("controller", 0xe1, 0, 64);
      f.msg("controller", 0xe2, 0, 64);
      f.msg("controller", 0xe0, 0, 96); // manager +1 reaches both pedal-held voices
      expect(releases).toEqual([]);
      expect(bends.get(60)).toBe(25);
      expect(harmony.at(-1)).toMatchObject({ type: "expression", contact: extra, expression: { bend: -23 } });

      f.msg("controller", 0xb0, 64, 0);
      expect(releases).toEqual([60]);
      expect(harmony.at(-1)).toEqual({ type: "release", contact: extra, immediate: undefined });
      f.msg("controller", 0x8e, 71, 0);
      expect(releases).toEqual([60, 71]);
    } finally {
      midi.disconnectMidi();
    }
  });
});
