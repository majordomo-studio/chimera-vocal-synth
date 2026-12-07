/**
 * Sing mode's live path end to end, without a browser: the key handling in src/ui/singing.ts
 * talks to a stand-in for the audio engine that does what the worklet does with each message
 * (schedule at clock + lead, release by tag, cancel), on the real engine (the wasm build, in its
 * own instance as in the worklet). The store's tab switches are tested here too, against the
 * same stand-in: a second file mocking the engine module would replace this one's mid-run.
 */
import { describe, expect, mock, test } from "bun:test";
import { initEngine, WasmVoice } from "./harness.ts";
import { NEUTRAL_EXPRESSION, type Gesture, type NoteExpression } from "../src/wasm/types.ts";
import type { SungPitch, ToWorklet } from "../src/worklet/protocol.ts";
const MALE = { female: 0, child: 0 };

await initEngine();
const { activation, planNoteOff } = await import("../src/wasm/engine.ts");
const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

const FS = 48000;
let voice = new WasmVoice(FS);
let primaryCuts = 0;
/** what the worklet answers when a scheduled plan starts (singing.ts registers one at import) */
let planned: (m: { type: "planned"; id: number; t0: number; end: number }) => void = () => {};
type SungHarmony = Omit<Extract<ToWorklet, { type: "singHarmonyNote" }>, "type">;
let sharedSyllables: SungHarmony[] = [];
const fakeEngine = {
  latest: null,
  voiceClock: () => voice.clock,
  onPlanned: (f: typeof planned) => ((planned = f), () => {}),
  scheduleGestures: (gs: Gesture[], lead = 0.006, _anchor?: unknown, pitch?: SungPitch, sungCoda?: number) => {
    voice.schedule(gs, lead, false, pitch, sungCoda);
  },
  schedule: (plan: { gestures: Gesture[] }) => {
    voice.schedule(plan.gestures, 0.03, true);
    return 1;
  },
  noteExpression: (expression: NoteExpression = NEUTRAL_EXPRESSION, f0?: number, reset = false) => {
    if (f0 !== undefined) voice.setSource({ f0 });
    voice.noteExpression(expression, reset);
  },
  sungExpression: (expression: NoteExpression) => voice.sungExpression(expression),
  release: (tag: number) => voice.release(tag),
  stopSpeech: () => voice.stop(),
  silencePrimary: () => {
    voice.cutSound();
    primaryCuts++;
  },
  gate: (level: number) => voice.setGate(level),
  singHarmonyNote: (note: SungHarmony) => sharedSyllables.push(note),
};
let startAudio: () => void = () => {};
const engineStub = new Proxy(
  {
    ...fakeEngine,
    start: () => new Promise<void>((r) => (startAudio = r)),
  } as Record<string, unknown>,
  // every other engine call the store makes (volume, body…) does nothing here
  { get: (t, k) => (k in t ? t[k as string] : () => {}), set: (t, k, v) => ((t[k as string] = v), true) },
);
mock.module("../src/audio/AudioEngine.ts", () => ({ engine: engineStub }));
const { useSing, singNoteOn, singNoteOff, expressSungNote, playTune, stopSinging, tickSinging } = await import("../src/ui/singing.ts");
const gesturesOf = () => voice.score();
/** breath the score is giving now (strength-weighted activation of breath gestures) */
const breathNow = () => {
  const t = voice.clock;
  let breath = 0;
  for (const g of voice.score()) if (g.targets.breath !== undefined) breath += activation(g, t) * g.strength;
  return breath;
};

/** Render `sec` seconds; per 2.7 ms block: f0, voicing, output RMS, narrowest oral area. */
function run(sec: number) {
  const n = Math.round(sec * FS);
  const f0: number[] = [], voicing: number[] = [], rms: number[] = [], minOral: number[] = [];
  for (let i = 0; i < n; i += 128) {
    const m = Math.min(128, n - i);
    const out = voice.render(m);
    let e = 0;
    for (let j = 0; j < m; j++) e += out[j] * out[j];
    rms.push(Math.sqrt(e / m));
    const st = voice.state();
    f0.push(st.f0);
    voicing.push(st.voicing);
    let mn = Infinity;
    for (const a of st.orAreas) mn = Math.min(mn, a);
    minOral.push(mn);
  }
  // the last 40 % of the span, where a note has settled
  const late = <T,>(xs: T[]) => xs.slice(Math.floor(xs.length * 0.6));
  return { f0, voicing, rms, minOral, late };
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const cents = (f: number, midi: number) => 1200 * Math.log2(f / midiToHz(midi));

describe("Sing mode, live keys", () => {
  test.each([
    { name: "held vowel", words: "ah ah ah", originalBend: 12, incomingBend: 0 },
    { name: "diphthong, coda and voiced onset", words: "find new words", originalBend: 12, incomingBend: 0 },
    { name: "bend after a neutral strike", words: "find new words", originalBend: 0, incomingBend: -12 },
  ])("notes with equal effective pitch stay steady across $name", ({ words, originalBend, incomingBend }) => {
    stopSinging();
    voice = new WasmVoice(FS);
    try {
      useSing.getState().setLyrics(words);
      useSing.getState().setVibrato(0);
      voice.setSource({ drift: 0 });
      singNoteOn(60, 96, MALE, { ...NEUTRAL_EXPRESSION, bend: originalBend });
      run(0.35);
      singNoteOn(72, 96, MALE);
      if (incomingBend) expressSungNote(72, { ...NEUTRAL_EXPRESSION, bend: incomingBend });
      const transition = run(0.35);
      const active = transition.f0.filter((_, i) => transition.voicing[i] > 0.5 && transition.rms[i] > 0.01);
      const target = 72 + incomingBend;
      expect(active.length).toBeGreaterThan(40);
      expect(Math.abs(cents(Math.min(...active), target))).toBeLessThan(45);
      expect(Math.abs(cents(median(transition.late(transition.f0)), target))).toBeLessThan(20);
      expect(useSing.getState().cursor).toBe(2);
    } finally {
      stopSinging();
    }
  });

  test.each([
    { name: "same-frame diphthong", words: "find mine words", between: 0 },
    { name: "diphthong just after the strike", words: "find mine words", between: 256 },
    { name: "diphthong before its next vowel", words: "find mine words", between: 2432 },
    { name: "same-frame melisma before a consonant", words: "mine - words", between: 0 },
    { name: "same-frame melisma between vowels", words: "ah - land", between: 0 },
    { name: "released coda", words: "find mine words", between: 0, releaseBefore: true },
    { name: "return to a held key", words: "find mine words", between: 4736, fallback: true },
  ])("an unstarted bent note supplies no pitch during $name", ({ words, between, releaseBefore, fallback }) => {
    stopSinging();
    voice = new WasmVoice(FS);
    try {
      useSing.getState().setLyrics(words);
      useSing.getState().setVibrato(0);
      voice.setSource({ drift: 0 });
      const originalExpression = { ...NEUTRAL_EXPRESSION, bend: 12 };
      singNoteOn(60, 96, MALE, originalExpression);
      run(0.35);
      singNoteOn(64, 96, MALE, { ...NEUTRAL_EXPRESSION, bend: 20 });
      run(between / FS);
      if (releaseBefore) {
        singNoteOff(60, MALE);
        singNoteOff(64, MALE);
      }
      if (fallback) singNoteOff(64, MALE, () => originalExpression);
      else singNoteOn(72, 96, MALE);
      const transition = run(20480 / FS);
      const voiced = transition.f0.filter((_, i) => transition.voicing[i] > 0.5 && transition.rms[i] > 0.01);
      expect(voiced.length).toBeGreaterThan(70);
      expect(Math.abs(cents(Math.min(...voiced), 72))).toBeLessThan(45);
      expect(Math.abs(cents(Math.max(...voiced), 72))).toBeLessThan(45);
      expect(useSing.getState().cursor).toBe(fallback ? 2 : 0);
    } finally {
      stopSinging();
    }
  });

  test.each(["released vowel", "local key", "other MIDI input", "two released codas", "reconnected input"])("zone panic and an already released coda with %s", async (survivor) => {
    const { useStore } = await import("../src/ui/store.ts");
    type Input = { id: string; name: string; state: string; onmidimessage: ((event: { data: Uint8Array }) => void) | null };
    const port = (id: string): Input => ({ id, name: id, state: "connected", onmidimessage: null });
    const owner = port("releasing-zone"), other = port("other-zone");
    const previous = Object.getOwnPropertyDescriptor(navigator, "requestMIDIAccess");
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: async () => ({ inputs: new Map([[owner.id, owner], [other.id, other]]), onstatechange: null }),
    });
    const send = (input: Input, ...bytes: number[]) => input.onmidimessage?.({ data: Uint8Array.from(bytes) });
    const configure = (input: Input) => {
      send(input, 0xb0, 101, 0);
      send(input, 0xb0, 100, 6);
      send(input, 0xb0, 6, 2);
    };
    const state = useStore.getState;
    stopSinging();
    voice = new WasmVoice(FS);
    primaryCuts = 0;
    useStore.setState({ started: true, mode: "sing", body: MALE, hold: false, heldNotes: [], mpeSingHarmony: false });
    try {
      useSing.getState().setLyrics("land cats now");
      state().setMidi(true);
      await Promise.resolve();
      configure(owner);
      configure(other);
      send(owner, 0x91, 57, 96);
      run(0.24);
      send(owner, 0x81, 57, 0);
      expect(state().heldNotes).toEqual([]);
      const coda = gesturesOf().filter((g) => g.label === "n");
      expect(coda.length).toBeGreaterThan(0);
      run(coda[0].t0 - voice.clock + 0.018);
      expect(run(128 / FS).rms[0]).toBeGreaterThan(1e-4);
      send(other, 0xb0, 120, 0); // same manager channel on an independent port
      send(owner, 0xb1, 120, 0); // member copies do not panic under the browser convention
      expect(primaryCuts).toBe(0);

      if (survivor === "local key") state().noteOn(57);
      if (survivor === "other MIDI input") send(other, 0x91, 57, 96);
      if (survivor === "two released codas") {
        send(other, 0x91, 57, 96);
        send(other, 0x81, 57, 0);
        expect(gesturesOf().some((g) => g.label === "s")).toBe(true);
        send(other, 0xb0, 120, 0);
        expect(primaryCuts).toBe(0); // the shared primary still has another zone's coda
      }
      if (survivor === "reconnected input") {
        state().setMidi(false);
        state().setMidi(true);
        await Promise.resolve();
        configure(owner);
      }
      const cursor = useSing.getState().cursor;
      send(owner, 0xb0, 120, 0);
      expect(useSing.getState().cursor).toBe(cursor);
      if (survivor === "released vowel") {
        expect(primaryCuts).toBe(1);
        expect(gesturesOf()).toEqual([]);
      } else if (survivor === "two released codas" || survivor === "reconnected input") {
        expect(primaryCuts).toBe(0);
        expect(state().heldNotes).toEqual([]);
        expect(gesturesOf().some((g) => g.label === "n")).toBe(true);
      } else {
        expect(primaryCuts).toBe(0);
        expect(state().heldNotes).toEqual([57]);
        const audio = run(0.25);
        expect(median(audio.late(audio.rms))).toBeGreaterThan(1e-4);
        if (survivor === "local key") state().noteOff(57);
        else send(other, 0x81, 57, 0);
      }
    } finally {
      state().setMidi(false);
      stopSinging();
      if (previous) Object.defineProperty(navigator, "requestMIDIAccess", previous);
      else Reflect.deleteProperty(navigator, "requestMIDIAccess");
    }
  });

  test.each(["play", "sing"] as const)("zone All Sounds Off immediately silences the primary in %s", async (mode) => {
    const { useStore } = await import("../src/ui/store.ts");
    const port = {
      id: "zone-primary", name: "Zone primary", state: "connected",
      onmidimessage: null as ((event: { data: Uint8Array }) => void) | null,
    };
    const otherPort = { ...port, id: "ordinary", name: "Ordinary" };
    const previous = Object.getOwnPropertyDescriptor(navigator, "requestMIDIAccess");
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: async () => ({ inputs: new Map([[port.id, port], [otherPort.id, otherPort]]), onstatechange: null }),
    });
    const send = (...bytes: number[]) => port.onmidimessage?.({ data: Uint8Array.from(bytes) });
    const ordinary = (...bytes: number[]) => otherPort.onmidimessage?.({ data: Uint8Array.from(bytes) });
    const state = useStore.getState;
    stopSinging();
    voice = new WasmVoice(FS);
    primaryCuts = 0;
    useStore.setState({ started: true, mode, body: MALE, hold: false, heldNotes: [] });
    try {
      useSing.getState().setLyrics("land now");
      state().setMidi(true);
      await Promise.resolve();
      send(0xb0, 101, 0);
      send(0xb0, 100, 6);
      send(0xb0, 6, 2);
      send(0xb0, 64, 127);
      send(0x91, 57, 96);
      const audible = run(0.24);
      expect(median(audible.late(audible.rms))).toBeGreaterThan(1e-4);
      send(0x81, 57, 0);
      send(0xb1, 120, 0);
      expect(state().heldNotes).toEqual([57]);
      expect(primaryCuts).toBe(0);
      send(0xb0, 120, 0);
      expect(state().heldNotes).toEqual([]);
      expect(primaryCuts).toBe(1);
      if (mode === "sing") expect(gesturesOf()).toEqual([]);
      else expect(run(128 / FS).rms[0]).toBe(0);
      send(0xb0, 64, 0);

      useSing.getState().setLyrics("cats land now");
      ordinary(0x95, 60, 96);
      send(0x91, 57, 74);
      run(0.24);
      const cursor = useSing.getState().cursor;
      const breath = gesturesOf().filter((g) => g.targets.breath !== undefined).at(-1)?.targets.breath;
      send(0xb0, 120, 0);
      expect(state().heldNotes).toEqual([60]);
      expect(primaryCuts).toBe(2);
      expect(useSing.getState().cursor).toBe(cursor);
      if (mode === "sing") {
        expect(gesturesOf().some((g) => g.label === "l" || g.label === "n")).toBe(false);
        expect(gesturesOf().filter((g) => g.targets.breath !== undefined).at(-1)?.targets.breath).toBe(breath);
      }
      const survivor = run(0.3);
      expect(Math.abs(cents(median(survivor.late(survivor.f0)), 60))).toBeLessThan(20);
      expect(median(survivor.late(survivor.rms))).toBeGreaterThan(1e-4);
      ordinary(0xb5, 120, 0);
      expect(state().heldNotes).toEqual([]);
      expect(primaryCuts).toBe(2);
      if (mode === "sing") expect(gesturesOf().some((g) => g.label === "n")).toBe(true);

      send(0x91, 62, 96);
      ordinary(0x95, 62, 96); // same-pitch MIDI owner on another input
      send(0xb0, 120, 0);
      expect(state().heldNotes).toEqual([62]);
      expect(primaryCuts).toBe(2);
      ordinary(0x85, 62, 0);
      send(0x91, 64, 96);
      state().noteOn(64); // same-pitch screen or typing key
      send(0xb0, 120, 0);
      expect(state().heldNotes).toEqual([64]);
      expect(primaryCuts).toBe(2);
      state().noteOff(64);
      expect(state().heldNotes).toEqual([]);
    } finally {
      state().setMidi(false);
      stopSinging();
      if (previous) Object.defineProperty(navigator, "requestMIDIAccess", previous);
      else Reflect.deleteProperty(navigator, "requestMIDIAccess");
    }
  });

  test.each([["cats", "k", "s"], ["land", "l", "n"]])("a chord on %s shares a vowel and ends with one coda", async (word, onset, coda) => {
    const { useStore } = await import("../src/ui/store.ts");
    const port = {
      id: "sing-chord", name: "Sing chord", state: "connected",
      onmidimessage: null as ((event: { data: Uint8Array; timeStamp: number }) => void) | null,
    };
    const previous = Object.getOwnPropertyDescriptor(navigator, "requestMIDIAccess");
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: async () => ({ inputs: new Map([[port.id, port]]), onstatechange: null }),
    });
    const state = useStore.getState;
    let timeStamp = 1000;
    const send = (...bytes: number[]) => port.onmidimessage?.({ data: Uint8Array.from(bytes), timeStamp });
    stopSinging();
    voice = new WasmVoice(FS);
    sharedSyllables = [];
    useStore.setState({ started: true, mode: "sing", body: MALE, heldNotes: [], mpeSingHarmony: false });
    try {
      useSing.getState().setLyrics(`${word} run now`);
      useSing.getState().setVibrato(0);
      const singleCoda = planNoteOff(useSing.getState().syllables[0], 57, MALE).filter((g) => g.label === coda);
      expect(singleCoda.length).toBeGreaterThan(0);
      state().setMidi(true);
      await Promise.resolve();
      state().setMpeHarmony(true);
      send(0xb0, 101, 0);
      send(0xb0, 100, 6);
      send(0xb0, 6, 2);
      send(0x91, 57, 96);
      timeStamp += 48;
      send(0xe2, 43, 73); // +7 semitones for the second finger
      send(0x92, 57, 96); // same absolute MIDI pitch, separate contact
      expect(useSing.getState().cursor).toBe(1);
      expect(gesturesOf().some((g) => g.label === onset)).toBe(true);
      expect(sharedSyllables).toHaveLength(1);
      const joined = sharedSyllables[0];
      expect(joined.anchorTag).not.toBe(joined.tag);
      expect(joined.gestures.some((g) => g.label === onset || g.label === coda)).toBe(false);
      expect(joined.expression.bend).toBeCloseTo(7, 2);
      run(0.23);
      send(0x81, 57, 0);
      expect(gesturesOf().some((g) => g.label === coda)).toBe(false); // keep the coda for the last voice
      expect(state().mpeHarmonyNote).toBe(57);
      send(0x82, 57, 0);
      const renderedCoda = gesturesOf().filter((g) => g.label === coda);
      expect(renderedCoda).toHaveLength(singleCoda.length);
      expect(state().mpeHarmonyNote).toBeNull();
      expect(useSing.getState().cursor).toBe(1);
      if (word === "land") {
        const start = voice.clock;
        const end = Math.max(...renderedCoda.map((g) => g.t1));
        const { voicing } = run(end - start);
        expect(voicing.some((value, block) => {
          const time = start + (block + 1) * 128 / FS;
          return value > 0.25 && renderedCoda.some((g) => time >= g.t0 + 0.015 && time < g.t1);
        })).toBe(true);
      }

      timeStamp = 2000;
      send(0x91, 60, 96);
      timeStamp += 65;
      // Queued hardware messages can reach JavaScript together. Use their input timestamps.
      send(0x92, 64, 96); // a deliberate later strike advances the phrase on the primary voice
      expect(sharedSyllables).toHaveLength(1);
      expect(useSing.getState().cursor).toBe(0);

      send(0x81, 60, 0);
      send(0x82, 64, 0);
      send(0xb0, 64, 127);
      timeStamp = 3000;
      send(0x91, 57, 96);
      send(0x81, 57, 0); // audio sustains but the lead is physically up
      timeStamp += 25;
      send(0x92, 64, 96);
      expect(sharedSyllables).toHaveLength(1);
      expect(useSing.getState().cursor).toBe(2); // the quick new attack still advances the melody
      send(0x82, 64, 0);
      send(0xb0, 64, 0);
    } finally {
      state().setMidi(false);
      state().setMpeHarmony(false);
      stopSinging();
      if (previous) Object.defineProperty(navigator, "requestMIDIAccess", previous);
      else Reflect.deleteProperty(navigator, "requestMIDIAccess");
    }
  });

  test("a held vowel bends without moving the words or starting another syllable", () => {
    stopSinging();
    voice = new WasmVoice(FS);
    useSing.getState().setLyrics("Hello there");
    useSing.getState().setVibrato(0);
    singNoteOn(60, 96, MALE);
    const cursor = useSing.getState().cursor;
    const held = run(0.32);
    expect(Math.abs(cents(median(held.late(held.f0)), 60))).toBeLessThan(20);
    expressSungNote(62, { ...NEUTRAL_EXPRESSION, bend: -12, slide: 1 }); // a controller belonging to a different pitch
    const untouched = run(0.22);
    expect(Math.abs(cents(median(untouched.late(untouched.f0)), 60))).toBeLessThan(20);
    const before = voice.state().pressure;
    expressSungNote(60, { bend: 7, pressure: 0.8, slide: 0.25 });
    const bent = run(0.32);
    expect(Math.abs(cents(median(bent.late(bent.f0)), 67))).toBeLessThan(20);
    expect(median(bent.late(bent.rms))).toBeGreaterThan(1e-4);
    expect(voice.state().pressure).toBeGreaterThan(before * 1.4);
    expect(useSing.getState().cursor).toBe(cursor);
    singNoteOff(60, MALE);
    stopSinging();
  });

  test.each([
    { label: "Note Off", release: [0x81, 48, 0], pedalUp: [0xb0, 64, 0], resetsManager: false },
    { label: "manager All Notes Off", release: [0xb0, 123, 0], pedalUp: [0xb0, 64, 0], resetsManager: false },
    { label: "manager Reset All Controllers", release: [0x81, 48, 0], pedalUp: [0xb0, 121, 0], resetsManager: true },
  ])("Web MIDI damper preserves the member bend through a voiced coda after $label", async ({ release, pedalUp, resetsManager }) => {
    const { useStore } = await import("../src/ui/store.ts");
    const port = {
      id: "pedal-keyboard", name: "Pedal keyboard", state: "connected",
      onmidimessage: null as ((event: { data: Uint8Array }) => void) | null,
    };
    const previous = Object.getOwnPropertyDescriptor(navigator, "requestMIDIAccess");
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: async () => ({ inputs: new Map([[port.id, port]]), onstatechange: null }),
    });
    const send = (...bytes: number[]) => port.onmidimessage?.({ data: Uint8Array.from(bytes) });
    const state = useStore.getState;
    stopSinging();
    voice = new WasmVoice(FS);
    useStore.setState({ started: true, mode: "play", body: MALE, heldNotes: [] });
    try {
      state().setMidi(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state().midi.status).toBe("on");
      send(0xb0, 101, 0);
      send(0xb0, 100, 6);
      send(0xb0, 6, 2);
      send(0xb0, 64, 127);
      send(0x91, 48, 96);
      send(0x81, 48, 0);
      expect(state().heldNotes).toEqual([48]);
      state().setMode("sing");
      expect(state().heldNotes).toEqual([]);
      send(0x81, 48, 0); // a late release from Play cannot claim the new mode

      useSing.getState().setLyrics("man goes");
      useSing.getState().setVibrato(0);
      send(0xe1, 0, 72); // six semitones on the configured member
      if (resetsManager) {
        send(0xb0, 101, 0);
        send(0xb0, 100, 0);
        send(0xb0, 6, 12);
        send(0xe0, 0, 96); // six more semitones from the manager
      }
      send(0x91, 48, 96); // the same pitch starts fresh in Sing
      expect(useSing.getState().cursor).toBe(1);
      run(0.25);
      send(...release);
      send(0xe1, 0, 64); // channel state for the next physical note
      const held = run(0.25);
      expect(state().heldNotes).toEqual([48]);
      expect(Math.abs(cents(median(held.late(held.f0)), resetsManager ? 60 : 54))).toBeLessThan(30);
      expect(useSing.getState().cursor).toBe(1);
      expect(gesturesOf().some((g) => g.label === "n")).toBe(false);

      send(...pedalUp);
      expect(state().heldNotes).toEqual([]);
      expect(gesturesOf().some((g) => g.label === "n")).toBe(true);
      const coda = run(0.14);
      expect(coda.f0.some((f, i) => i > 15 && coda.voicing[i] > 0.4 && Math.abs(cents(f, 54)) < 75)).toBe(true);
      expect(useSing.getState().cursor).toBe(1);

      useSing.getState().setLyrics("one two three");
      send(0xb0, 64, 127);
      send(0x91, 48, 96);
      send(0x81, 48, 0);
      expect(useSing.getState().cursor).toBe(1);
      send(0x91, 48, 96); // the only owner pressed the same key again
      expect(useSing.getState().cursor).toBe(2);
      send(0x91, 48, 96); // already physically held, so this is a duplicate
      send(0x81, 48, 0);
      send(0xb0, 64, 0);
      expect(state().heldNotes).toEqual([]);
      expect(useSing.getState().cursor).toBe(2);
    } finally {
      state().setMidi(false);
      stopSinging();
      state().setMode("play");
      if (previous) Object.defineProperty(navigator, "requestMIDIAccess", previous);
      else Reflect.deleteProperty(navigator, "requestMIDIAccess");
    }
  });

  test("the local and Web MIDI owners of one pitch release independently without advancing the lyric", async () => {
    const { useStore } = await import("../src/ui/store.ts");
    const state = useStore.getState;
    state().setMode("play");
    state().setMode("sing");
    useStore.setState({ started: true, body: MALE });
    voice = new WasmVoice(FS);
    useSing.getState().setLyrics("one two three");
    useSing.getState().setVibrato(0);
    const bent = { ...NEUTRAL_EXPRESSION, bend: 6 };
    try {
      state().noteOn(48, 96, bent); // hardware owns the pitch, possibly retained by its pedal
      state().noteOn(48); // the local co-owner temporarily plays it neutral
      expect(useSing.getState().cursor).toBe(1);
      const shared = run(0.3);
      expect(Math.abs(cents(median(shared.late(shared.f0)), 48))).toBeLessThan(30);
      state().noteOff(48);
      expect(state().heldNotes).toEqual([48]);
      const midiOnly = run(0.3);
      expect(Math.abs(cents(median(midiOnly.late(midiOnly.f0)), 54))).toBeLessThan(30);
      expect(useSing.getState().cursor).toBe(1);
      state().noteOff(48, true);
      expect(state().heldNotes).toEqual([]);

      state().noteOn(52);
      state().noteOn(52, 96, bent);
      expect(useSing.getState().cursor).toBe(2);
      state().noteOff(52, true); // hardware releases first, leaving the local note neutral
      expect(state().heldNotes).toEqual([52]);
      const localOnly = run(0.3);
      expect(Math.abs(cents(median(localOnly.late(localOnly.f0)), 52))).toBeLessThan(30);
      expect(useSing.getState().cursor).toBe(2);
      state().noteOff(52);
      expect(state().heldNotes).toEqual([]);
    } finally {
      state().setMode("play");
    }
  });

  test("each key sings the next syllable at its pitch; legato, melisma and release to silence", () => {
    voice = new WasmVoice(FS);
    useSing.getState().setVibrato(0);
    useSing.getState().setLyrics("la ma -");
    expect(useSing.getState().syllables.map((s) => s.text)).toEqual(["la", "ma", "~"]);
    run(0.1);

    // first key: /la/ on A2
    singNoteOn(45, 96, MALE);
    expect(useSing.getState().cursor).toBe(1);
    const a = run(0.5);
    expect(Math.abs(cents(median(a.late(a.f0)), 45))).toBeLessThan(30);
    expect(Math.min(...a.late(a.voicing))).toBeGreaterThan(0.5);

    // second key pressed while the first is down: legato into /ma/ on C3 (the lips close once)
    singNoteOn(48, 96, MALE);
    const b = run(0.5);
    expect(Math.abs(cents(median(b.late(b.f0)), 48))).toBeLessThan(30);
    expect(Math.min(...b.minOral)).toBeLessThan(0.05); // the /m/ closure
    expect(Math.min(...b.late(b.minOral))).toBeGreaterThan(0.2); // open again on the vowel

    // releasing the first key (no longer sounding) changes nothing
    singNoteOff(45, MALE);
    const c = run(0.2);
    expect(Math.min(...c.voicing)).toBeGreaterThan(0.5);

    // melisma: the vowel carries on to E3 without a consonant
    singNoteOn(52, 96, MALE);
    expect(useSing.getState().cursor).toBe(0); // wrapped round
    const d = run(0.5);
    expect(Math.abs(cents(median(d.late(d.f0)), 52))).toBeLessThan(30);
    expect(Math.min(...d.minOral)).toBeGreaterThan(0.2);
    expect(Math.min(...d.voicing)).toBeGreaterThan(0.5);

    // releasing E3 while C3 is still down glides back to C3 on the same vowel
    singNoteOff(52, MALE);
    const e = run(0.4);
    expect(Math.abs(cents(median(e.late(e.f0)), 48))).toBeLessThan(30);
    expect(Math.min(...e.voicing)).toBeGreaterThan(0.5);

    // last key up: the note ends and the voice falls silent
    singNoteOff(48, MALE);
    const f = run(0.6);
    let peak = 0;
    for (const r of [...a.rms, ...b.rms]) peak = Math.max(peak, r);
    expect(Math.max(...f.rms.slice(Math.floor(0.3 * FS / 128)))).toBeLessThan(peak * 0.003); // < -50 dB
  });

  test("a soft key breathes less than a hard one", () => {
    const level = (velocity: number) => {
      voice = new WasmVoice(FS);
      useSing.getState().setLyrics("ah");
      run(0.05);
      singNoteOn(50, velocity, MALE);
      const r = run(0.5);
      singNoteOff(50, MALE);
      run(0.4);
      return { rms: median(r.late(r.rms)) };
    };
    const soft = level(30), hard = level(127);
    if (process.env.SING_VERBOSE) console.log(`hard vs soft key: ${(20 * Math.log10(hard.rms / soft.rms)).toFixed(1)} dB`);
    expect(hard.rms / soft.rms).toBeGreaterThan(1.6); // > 4 dB
  });

  test("a tune still waiting for audio or the dictionary is cancelled by a stop", async () => {
    voice = new WasmVoice(FS);
    let scheduled = 0;
    const schedule = engineStub.schedule as typeof fakeEngine.schedule;
    engineStub.schedule = (plan: { gestures: Gesture[] }) => (scheduled++, schedule(plan));
    let go!: () => void;
    const waiting = playTune("dreamy", MALE, () => new Promise<void>((r) => (go = r)));
    stopSinging(); // e.g. the mode changed while audio was starting
    go();
    expect(await waiting).toBe(false);
    expect(scheduled).toBe(0);
    expect(useSing.getState().playing).toBeNull();
    expect(await playTune("dreamy", MALE, () => Promise.resolve())).toBe(true);
    expect(scheduled).toBe(1);
    expect(useSing.getState().playing).toBe("dreamy");
    stopSinging();
    engineStub.schedule = schedule;
  });

  test("a tune sings the player's own words and leaves them as they are; the end is reported once", async () => {
    voice = new WasmVoice(FS);
    const sing = useSing.getState;
    sing().setLyrics("my own words to sing");
    sing().setCursor(2);
    let ended = 0;
    await playTune("joyful", MALE, () => Promise.resolve(), { onEnd: () => ended++ });
    expect(sing().playing).toBe("joyful");
    expect(sing().lyrics).toBe("my own words to sing");
    expect(sing().syllables.map((s) => s.text)).toEqual(["my", "own", "words", "to", "sing"]);
    expect(sing().cursor).toBe(2);
    // the syllable being sung, in the player's lyrics: the first, a little after the first beat
    planned({ type: "planned", id: 1, t0: voice.clock - 0.5, end: 0 });
    tickSinging();
    expect(sing().at).toBe(0);
    // sung to the end
    planned({ type: "planned", id: 1, t0: voice.clock - 1000, end: 0 });
    tickSinging();
    tickSinging();
    expect(sing().playing).toBeNull();
    expect(ended).toBe(1);
    // stopped: not reported as ended
    await playTune("joyful", MALE, () => Promise.resolve(), { onEnd: () => ended++ });
    stopSinging();
    expect(ended).toBe(1);
    // words typed during a tune stop it
    await playTune("joyful", MALE, () => Promise.resolve());
    sing().setLyrics("typed during the song");
    expect(sing().playing).toBeNull();
    expect(sing().lyrics).toBe("typed during the song");
  });

  test("a run's hooks: no start for a run stopped while starting; a stop from anywhere is reported", async () => {
    // Video's clip lives in these: it once began recording for a start that had been cancelled
    voice = new WasmVoice(FS);
    const log: string[] = [];
    const hooks = { onStart: () => log.push("start"), onEnd: () => log.push("end"), onStop: () => log.push("stop") };
    let go!: () => void;
    const waiting = playTune("joyful", MALE, () => new Promise<void>((r) => (go = r)), hooks);
    stopSinging(); // the mode or body changed while audio was starting
    go();
    expect(await waiting).toBe(false);
    expect(log).toEqual([]);
    await playTune("joyful", MALE, () => Promise.resolve(), hooks);
    expect(log).toEqual(["start"]);
    stopSinging();
    expect(log).toEqual(["start", "stop"]);
    // a start that throws (the browser can't record): nothing is sung
    let scheduled = 0;
    const schedule = engineStub.schedule as typeof fakeEngine.schedule;
    engineStub.schedule = (plan: { gestures: Gesture[] }) => (scheduled++, schedule(plan));
    const failed = await playTune("joyful", MALE, () => Promise.resolve(), { onStart: () => { throw new Error("no recorder"); } }).catch(() => "threw");
    expect(failed).toBe("threw");
    expect(scheduled).toBe(0);
    expect(useSing.getState().playing).toBeNull();
    engineStub.schedule = schedule;
  });

  test("every demo song can be chosen and sings its own words a syllable to a note; the player's words come back with a mood", async () => {
    // #87's tunes menu left out the contributed demo songs ("Ночной ветер", Daisy Bell)
    const { DEMO_SONGS, MandarinLexicon } = await import("../src/wasm/engine.ts");
    const { TUNES } = await import("../src/song/tunes.ts");
    // 送别 is in Han characters, read with the lexicon the page fetches (/data/mandarin.txt.gz)
    await new MandarinLexicon().load(new URL("../public/data/mandarin.txt.gz", import.meta.url).href);
    const melodies = TUNES.map((t) => JSON.stringify(t.phrases.flat()));
    for (const d of DEMO_SONGS) expect(melodies).toContain(JSON.stringify(d.notes.map(([m, b]) => [m, b])));
    const songs = TUNES.filter((t) => t.lyrics !== undefined);
    expect(songs.map((t) => t.name)).toContain("Ночной ветер");
    voice = new WasmVoice(FS);
    const sing = useSing.getState;
    let sent: { gestures: Gesture[] } | null = null;
    const schedule = engineStub.schedule as typeof fakeEngine.schedule;
    engineStub.schedule = (plan: { gestures: Gesture[] }) => ((sent = plan), schedule(plan));
    sing().setLyrics("my own words");
    for (const song of songs) {
      sing().setTune(song.id);
      expect(sing().lyrics).toBe(song.lyrics!);
      expect(await playTune(song.id, MALE, () => Promise.resolve())).toBe(true);
      expect(sent).not.toBeNull();
      // a syllable to each note: the n-th note is sung while the n-th syllable is lit
      const beat = 60 / song.bpm;
      const n = Math.min(5, song.phrases[0].length - 1);
      const start = song.phrases[0].slice(0, n).reduce((t, [, b]) => t + b * beat, 0.35);
      planned({ type: "planned", id: 1, t0: voice.clock - start - 0.01, end: 0 });
      tickSinging();
      expect(sing().at).toBe(n % sing().syllables.length);
      stopSinging();
    }
    sing().setTune("joyful");
    expect(sing().lyrics).toBe("my own words");
    // edited words are fitted to the song like any tune's
    sing().setTune(songs[0].id);
    sing().setLyrics("new words");
    expect(await playTune(songs[0].id, MALE, () => Promise.resolve())).toBe(true);
    stopSinging();
    engineStub.schedule = schedule;
    sing().setTune("dreamy");
    sing().setLyrics("Hello there");
  });

  test("Turkish lyrics: TR reads them and a tune sings them; a demo song is read as English, and the player's language comes back with a mood", async () => {
    const { TUNES } = await import("../src/song/tunes.ts");
    const { DEFAULT_LYRICS } = await import("../src/ui/singing.ts");
    voice = new WasmVoice(FS);
    const sing = useSing.getState;
    sing().setTune("joyful");
    sing().setLyrics(DEFAULT_LYRICS);
    // the opening words give way to Turkish's, and Turkish letters are read
    sing().setLang("tr");
    expect(sing().lyrics).toBe("Merhaba, ben havadan yapılmış bir sesim.");
    expect(sing().syllables.map((s) => s.text).slice(0, 5)).toEqual(["Mer", "ha", "ba", "ben", "ha"]);
    sing().setLyrics("çok güzel");
    expect(sing().syllables.map((s) => s.text)).toEqual(["çok", "gü", "zel"]);
    expect(await playTune("joyful", MALE, () => Promise.resolve())).toBe(true);
    expect(sing().syllables.map((s) => s.text)).toEqual(["çok", "gü", "zel"]);
    stopSinging();
    // a demo song in English brings its words, read as English
    const song = TUNES.find((t) => t.lyrics !== undefined && /^[ -~\s]*$/.test(t.lyrics))!;
    sing().setTune(song.id);
    expect(sing().lang).toBe("en");
    expect(sing().lyrics).toBe(song.lyrics!);
    sing().setTune("joyful");
    expect(sing().lang).toBe("tr");
    expect(sing().lyrics).toBe("çok güzel");
    sing().setLang("en");
    sing().setTune("dreamy");
    sing().setLyrics("Hello there");
  });

  test("empty lyrics sing the tune on la, highlighting nothing", async () => {
    voice = new WasmVoice(FS);
    const sing = useSing.getState;
    sing().setLyrics("");
    expect(await playTune("somber", MALE, () => Promise.resolve())).toBe(true);
    planned({ type: "planned", id: 1, t0: voice.clock - 0.5, end: 0 });
    tickSinging();
    expect(sing().at).toBe(-1);
    stopSinging();
    sing().setLyrics("Hello there");
  });

  test("a quick next note drops the last one's breath-out; leaving Sing cancels a pending ending", () => {
    voice = new WasmVoice(FS);
    useSing.getState().setVibrato(0);
    useSing.getState().setLyrics("cat dog");
    run(0.05);
    singNoteOn(50, 96, MALE);
    run(0.4);
    singNoteOff(50, MALE); // "cat": its /t/ and the breath-out are scheduled
    expect(gesturesOf().some((g) => g.label === "exhale")).toBe(true);
    run(0.02);
    singNoteOn(52, 96, MALE); // "dog" straight after
    expect(gesturesOf().some((g) => g.label === "exhale")).toBe(false);
    const d = run(0.4);
    expect(Math.min(...d.late(d.voicing))).toBeGreaterThan(0.5);
    singNoteOff(52, MALE); // "dog": its /g/ ending is scheduled...
    run(0.01);
    stopSinging(); // ...and the mode changes at once
    run(0.06);
    // the cancelled ending's breath is gone (the note's own breath is at the end of its 70 ms fade)
    expect(breathNow()).toBeLessThan(0.01);
  });

  test("overlapping endings all stay owned: a stop cancels every one", () => {
    voice = new WasmVoice(FS);
    useSing.getState().setLyrics("cats dogs");
    run(0.05);
    singNoteOn(50, 96, MALE);
    run(0.3);
    singNoteOff(50, MALE); // "cats": /ts/ and breath-out
    run(0.01);
    singNoteOn(52, 96, MALE);
    run(0.03);
    singNoteOff(52, MALE); // "dogs" released quickly, while the /ts/ is still going
    run(0.01);
    stopSinging();
    run(0.08);
    expect(breathNow()).toBeLessThan(0.01);
  });
});

describe("keys pressed before the audio has started", () => {
  test("only the press still down sings, once, and not after the body changed", async () => {
    const { useStore } = await import("../src/ui/store.ts");
    voice = new WasmVoice(FS);
    useStore.setState({ started: false, mode: "play" });
    useStore.getState().setMode("sing");
    useSing.getState().setLyrics("one two three");
    let scheduled = 0;
    const sg = engineStub.scheduleGestures as typeof fakeEngine.scheduleGestures;
    engineStub.scheduleGestures = (gs: Gesture[], lead?: number) => (scheduled++, sg(gs, lead));
    const st = useStore.getState();
    // press, release and press again while audio starts: one note, one syllable
    st.noteOn(50);
    st.noteOff(50);
    st.noteOn(50);
    startAudio();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(useStore.getState().started).toBe(true);
    expect(scheduled).toBe(1);
    expect(useSing.getState().cursor).toBe(1);
    useStore.getState().noteOff(50);

    // a press waiting for audio is dropped by a body change
    useStore.setState({ started: false });
    scheduled = 0;
    const before = useSing.getState().cursor;
    useStore.getState().noteOn(52);
    useStore.getState().setBody({ female: 1, child: 0 });
    startAudio();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(scheduled).toBe(0);
    expect(useSing.getState().cursor).toBe(before);
    engineStub.scheduleGestures = sg;
  });
});

describe("settings that belong to one tab stay in it", () => {
  const sent: { source: Record<string, unknown>[]; artic: Record<string, unknown>[] } = { source: [], artic: [] };
  const recording = async () => {
    const { useStore } = await import("../src/ui/store.ts");
    const { beatReady } = await import("../src/wasm/engine.ts");
    engineStub.setSource = (v: Record<string, unknown>) => void sent.source.push(v);
    engineStub.setArtic = (v: Record<string, unknown>) => void sent.artic.push(v);
    useStore.setState({ mode: "play", started: true, body: MALE });
    useStore.getState().setSource({ voiced: true });
    sent.source.length = sent.artic.length = 0;
    return { st: useStore.getState, beatReady };
  };
  const done = () => {
    delete engineStub.setSource;
    delete engineStub.setArtic;
  };

  test("Play's Whisper doesn't make Speak or Sing voiceless, and Play whispers again on return", async () => {
    const { st } = await recording();
    st().setSource({ voiced: false });
    st().setMode("speak");
    expect(st().source.voiced).toBe(true);
    expect(sent.source.at(-1)).toEqual({ voiced: true });
    st().setMode("sing");
    expect(st().source.voiced).toBe(true);
    st().setMode("play");
    expect(st().source.voiced).toBe(false);
    expect(sent.source.at(-1)).toEqual({ voiced: false });
    done();
  });

  test("Whisper is kept through Bestiary and Beatbox too, and left alone when off", async () => {
    const { st } = await recording();
    st().setSource({ voiced: false });
    st().setMode("bestiary");
    st().setMode("beatbox");
    expect(st().source.voiced).toBe(true);
    st().setMode("play");
    expect(st().source.voiced).toBe(false);
    st().setSource({ voiced: true });
    sent.source.length = 0;
    st().setMode("speak");
    st().setMode("play");
    expect(st().source.voiced).toBe(true);
    expect(sent.source.filter((v) => "voiced" in v)).toEqual([]);
    done();
  });

  test("leaving Beatbox puts back the pose from before it", async () => {
    const { st, beatReady } = await recording();
    st().setArtic({ jaw: 0.9, lipAp: 1.2, lipProt: 0.3 }, false);
    const before = { ...st().artic };
    st().setMode("beatbox");
    const ready = beatReady(MALE);
    expect(st().artic.jaw).toBeCloseTo(ready.jaw!, 6);
    expect(st().artic.lipAp).toBeCloseTo(ready.lipAp!, 6);
    st().setMode("play");
    expect(st().artic).toEqual(before);
    expect(st().tipFree).toBe(false);
    expect(sent.artic.at(-1)).toEqual(before);
    done();
  });

  test("a pose dragged inside Beatbox doesn't follow the player out either", async () => {
    const { st } = await recording();
    st().setArtic({ jaw: 0.7, lipAp: 0.8 }, true);
    const before = { ...st().artic };
    st().setMode("beatbox");
    st().setArtic({ jaw: 0.2, tbY: 2 });
    st().setMode("speak");
    expect(st().artic).toEqual(before);
    done();
  });
});

describe("a main button pressed before the audio is up", () => {
  const store = async () => (await import("../src/ui/store.ts")).useStore;
  const failing = () => Promise.reject(new Error("no audio device"));

  test("Breathe breathes once the audio starts, but not in a tab switched to meanwhile", async () => {
    const useStore = await store();
    const st = useStore.getState;
    useStore.setState({ started: false, mode: "play", hold: false });
    let pending = st().toggleBreath();
    startAudio();
    await pending;
    expect(st().hold).toBe(true);
    st().setHold(false);
    // a tab switched to meanwhile (Sing breathes by itself: a held breath would drone), and away
    // and back again: the press belonged to the Play the player left
    for (const away of [["sing"], ["sing", "play"]] as const) {
      useStore.setState({ started: false, mode: "play", hold: false });
      pending = st().toggleBreath();
      for (const m of away) st().setMode(m);
      startAudio();
      await pending;
      expect(st().hold).toBe(false);
    }
  });

  test("a second press of Breathe while the audio starts turns it off again", async () => {
    const useStore = await store();
    const st = useStore.getState;
    useStore.setState({ started: false, mode: "bestiary", hold: false });
    const first = st().toggleBreath();
    const second = st().toggleBreath();
    startAudio();
    await Promise.all([first, second]);
    expect(st().hold).toBe(false);
    useStore.setState({ mode: "play" });
  });

  test("a failed start leaves Breathe off and the beat stopped, so the buttons offer a retry", async () => {
    const useStore = await store();
    const start = engineStub.start;
    engineStub.start = failing;
    useStore.setState({ started: false, mode: "play", hold: false });
    await useStore.getState().toggleBreath();
    expect(useStore.getState().hold).toBe(false);
    expect(useStore.getState().startError).toBe("no audio device");
    useStore.getState().setMode("beatbox");
    useStore.getState().setBeatPlaying(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(useStore.getState().beat.playing).toBe(false);
    engineStub.start = start;
    useStore.setState({ startError: null });
  });
});
