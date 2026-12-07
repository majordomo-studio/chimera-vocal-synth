import { create } from "zustand";
import { engine } from "../audio/AudioEngine.ts";
import { inPlugin } from "../audio/pluginBridge.ts";
import { DEFAULT_SOURCE, type VoiceSource } from "../wasm/engine.ts";
import { NEUTRAL, restTip, type HumanArtic } from "../wasm/engine.ts";
import { defaultF0, PRESETS, sameBody, type BodyMix } from "./body.ts";
import { creatureById } from "../wasm/engine.ts";
import type { ParamDef } from "../wasm/types.ts";
import { BEAT_PRESETS, BASS_NOTE, beatReady, parseBeat, type BeatStep } from "../wasm/engine.ts";
import { sungHarmonyLead, singHarmonyOn, singHarmonyOff, singNoteOn, singNoteOff, singZoneSoundOff, expressSungNote, stopSinging, useSing } from "./singing.ts";
import { NEUTRAL_EXPRESSION, type NoteExpression } from "../wasm/types.ts";
import { stopSpeaking } from "./speech.ts";
import { connectMidi, discardMidiNotes, disconnectMidi, retireMidiHarmony, setMidiMpeFallbacksEnabled, type MidiInputStatus, type MidiStatus, type MidiZone } from "./midi.ts";

export type Mode = "play" | "speak" | "sing" | "bestiary" | "beatbox";

export interface BeatState {
  steps: (BeatStep | null)[];
  bpm: number;
  swing: number;
  playing: boolean;
  /** preset the pattern came from (null once edited) */
  preset: string | null;
  /** in the plugin: the sequencer follows the host's transport (the setting), it is doing so now, and the host's tempo */
  follow: boolean;
  following: boolean;
  hostBpm: number;
}

export interface ViewOptions {
  pressure: boolean;
  particles: boolean;
  grid: boolean;
  calipers: boolean;
  /** the face screen shows the head in 3D (turn it with the pointer; no handles) */
  threeD: boolean;
}

interface State {
  started: boolean;
  starting: boolean;
  startError: string | null;
  /** the device couldn't keep up at 48 kHz: the voice runs at 32 kHz (see AudioEngine) */
  lightAudio: boolean;
  /** the device can't keep up even so: the voice breaks up or goes silent */
  overloaded: boolean;
  /** the body shown; while the body pad is dragged it runs ahead of the voice (see previewBody) */
  body: BodyMix;
  source: VoiceSource;
  artic: HumanArtic;
  tipFree: boolean;
  volume: number;
  /** sustained breath (drone) independent of keys */
  hold: boolean;
  heldNotes: number[];
  view: ViewOptions;
  mode: Mode;
  setMode: (m: Mode) => void;
  /** active non-human creature in the bestiary */
  creature: string;
  cparams: Record<string, Record<string, number>>;
  setCreature: (id: string) => void;
  setCParam: (key: string, v: number) => void;
  playCall: (id: string, pitch?: number) => void;
  /** what the keys do in the bestiary: hold the voice at a pitch (null) or trigger this call */
  keyCall: string | null;
  setKeyCall: (id: string | null) => void;
  beat: BeatState;
  /** close-mic sound (proximity bass + compression) in beatbox mode */
  mic: boolean;
  /** hum note for new hum steps: follows the last key played */
  bassNote: number;
  setBeatSteps: (steps: (BeatStep | null)[], preset?: string | null) => void;
  /** one sound per step: set it, or clear the step if that sound is already there */
  toggleBeatStep: (i: number, id: string) => void;
  setBeatTempo: (v: { bpm?: number; swing?: number }) => void;
  setBeatPlaying: (on: boolean) => void;
  setBeatFollow: (on: boolean) => void;
  loadBeatPreset: (name: string) => void;
  beatHit: (id: string) => void;
  setMic: (on: boolean) => void;
  start: () => Promise<void>;
  /** switch the voice to this body (rebuilds its airway) */
  setBody: (b: BodyMix) => void;
  /** show this body without rebuilding the voice yet (a drag in progress; setBody commits it) */
  previewBody: (b: BodyMix) => void;
  setSource: (v: Partial<VoiceSource>) => void;
  setArtic: (v: Partial<HumanArtic>, tipFree?: boolean) => void;
  setVolume: (v: number) => void;
  setHold: (h: boolean) => void;
  /** Breathe: on (starting the audio first, if need be) or off */
  toggleBreath: () => Promise<void>;
  /** a key went down (velocity 1..127; the on-screen keys send 96) */
  noteOn: (midi: number, velocity?: number, expression?: NoteExpression, time?: number) => void;
  noteOff: (midi: number, fromMIDI?: boolean, zone?: MidiZone) => void;
  midi: { status: MidiStatus; inputs: MidiInputStatus[] };
  setMidi: (on: boolean) => void;
  mpeHarmony: boolean;
  mpeSingHarmony: boolean;
  mpeHarmonyNote: number | null;
  mpeHarmonyPreparing: boolean;
  setMpeHarmony: (enabled: boolean) => void;
  useLighterMpeHarmonyAudio: () => void;
  setView: (v: Partial<ViewOptions>) => void;
}

const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

/**
 * Map a key to a creature's pitch range: shift the whole keyboard by whole octaves so middle C
 * lands near the middle of the range (adjacent octaves stay distinct), then fold stragglers in.
 */
export function creatureKeyHz(midi: number, p: Pick<ParamDef, "min" | "max">): number {
  const shift = Math.round(Math.log2(Math.sqrt(p.min * p.max) / midiToHz(60)));
  let f = midiToHz(midi) * Math.pow(2, shift);
  while (f > p.max) f /= 2;
  while (f < p.min) f *= 2;
  return Math.min(p.max, f);
}

function updateGate(s: { hold: boolean; heldNotes: number[]; mode: Mode; keyCall: string | null }) {
  if (inPlugin) {
    // the keys' breath is Rust's, from whichever keys are down
    engine.pluginHold(s.hold);
    return;
  }
  // keys that trigger calls leave the breath to the call; sung notes breathe by themselves
  const keysBreathe = !(s.mode === "bestiary" && s.keyCall) && s.mode !== "sing";
  engine.gate(s.hold || (keysBreathe && s.heldNotes.length > 0) ? 1 : 0);
}

/** Web MIDI and local keys can hold the same pitch. Local keys are neutral while held. */
const midiExpression = new Map<number, NoteExpression>();
const localKeys = new Set<number>();
let currentHarmony: { contact: number; note: number; expression: NoteExpression; singing: boolean } | undefined;

function usesWebExpression(mode: Mode): boolean {
  return !inPlugin && (mode === "play" || mode === "sing");
}

export function mpeHarmonyAtRest(s: Pick<State, "heldNotes" | "hold" | "mpeHarmonyNote">): boolean {
  return !s.hold && s.heldNotes.length === 0 && s.mpeHarmonyNote === null;
}

function usesWebHarmony(s: State, mode = s.mode): boolean {
  return mode === "play" ? s.mpeHarmony : mode === "sing" && s.mpeSingHarmony;
}

function expressionOf(note: number): NoteExpression {
  return localKeys.has(note) ? NEUTRAL_EXPRESSION : (midiExpression.get(note) ?? NEUTRAL_EXPRESSION);
}

function refreshNoteExpression(s: State, note: number): void {
  if (s.mode === "play" && s.heldNotes.at(-1) === note) engine.noteExpression(expressionOf(note));
  else if (s.mode === "sing") expressSungNote(note, expressionOf(note));
}

function pitchPlay(note: number, snap = false): number {
  const f0 = midiToHz(note);
  engine.noteExpression(expressionOf(note), f0, false, snap);
  return f0;
}

/** Everything the voice plays from, sent to an engine that knows none of it (a new one). */
function sendState(s: State) {
  engine.setVolume(s.volume);
  if (!sameBody(s.body, PRESETS.male)) engine.setBody(s.body);
  engine.setSource(s.source);
  engine.setArtic(s.artic, s.tipFree);
  const last = s.heldNotes.at(-1);
  if (s.mode === "play" && last !== undefined) engine.noteExpression(expressionOf(last), s.source.f0, false, s.mpeHarmony);
  if (usesWebHarmony(s)) {
    engine.setWebHarmony(true);
    if (currentHarmony && !currentHarmony.singing) {
      engine.harmonyNote(currentHarmony.contact, currentHarmony.expression, midiToHz(currentHarmony.note));
    }
  }
  if (s.mode === "bestiary") engine.setCreature(s.creature, s.cparams[s.creature]);
  if (s.mode === "beatbox") {
    engine.setMic(s.mic);
    engine.setBeat({ steps: s.beat.steps, bpm: s.beat.bpm, swing: s.beat.swing, playing: s.beat.playing });
  }
  updateGate(s);
}

let startPromise: Promise<void> | null = null;

/**
 * A key pressed before the audio exists is sent once it does: only if that same press is still
 * down (not a later press of the same key) and the mode and body have not changed since.
 */
let pressSerial = 0;
const pressOf = new Map<number, number>();
let session = 0;

/**
 * Per-tab voice settings, kept out of the other tabs. Play's Whisper is the one switch for
 * voicing, and no other tab shows it: left on, Speak and Sing went voiceless with no way to tell
 * why. Beatbox closes the jaw and lips to its ready pose, and the pose stayed after leaving.
 */
let whisperInPlay = false;
let poseBeforeBeat: { artic: HumanArtic; tipFree: boolean } | null = null;

const FIRST_BEAT = BEAT_PRESETS[0];

export const useStore = create<State>((set, get) => ({
  started: false,
  starting: false,
  startError: null,
  lightAudio: false,
  overloaded: false,
  body: PRESETS.male,
  source: { ...DEFAULT_SOURCE },
  artic: (() => {
    const tip = restTip(NEUTRAL.jaw, NEUTRAL.tbX, NEUTRAL.tbY);
    return { ...NEUTRAL, ttX: tip.x, ttY: tip.y };
  })(),
  tipFree: true,
  volume: 0.8,
  hold: false,
  heldNotes: [],
  view: { pressure: true, particles: true, grid: false, calipers: true, threeD: false },
  // the app opens on Sing: hearing a song is the quickest way in (the plugin opens there too)
  mode: "sing",
  setMode: (m) => {
    const prev = get().mode;
    if (prev === m) return;
    if (inPlugin) {
      // Rust stops the notes and the breath when the mode changes, and sets Beatbox's posture
      set((s) => ({ mode: m, heldNotes: [], hold: false, artic: m === "beatbox" ? { ...s.artic, ...beatReady(s.body) } : s.artic }));
      engine.pluginMode(m);
      return;
    }
    session++;
    discardMidiNotes();
    setMidiMpeFallbacksEnabled(usesWebExpression(m));
    midiExpression.clear();
    localKeys.clear();
    if (prev === "play") engine.noteExpression(NEUTRAL_EXPRESSION, undefined, true);
    // notes held across the switch would keep breathing into the other voice
    set({ mode: m, heldNotes: [] });
    if (prev === "play" && !get().source.voiced) {
      whisperInPlay = true;
      get().setSource({ voiced: true });
    }
    if (m === "play" && whisperInPlay) {
      whisperInPlay = false;
      get().setSource({ voiced: false });
    }
    // speech belongs to Speak: under a creature the human clock stops and it would resume later
    if (prev === "speak" || m === "bestiary") stopSpeaking();
    if ((prev === "bestiary") !== (m === "bestiary")) {
      // a sustain belongs to the voice it was started on
      set({ hold: false });
      const s = get();
      engine.setCreature(m === "bestiary" ? s.creature : "human", s.cparams[s.creature]);
    }
    if (prev === "beatbox") {
      get().setBeatPlaying(false);
      engine.setMic(false);
      if (poseBeforeBeat) get().setArtic(poseBeforeBeat.artic, poseBeforeBeat.tipFree);
      poseBeforeBeat = null;
    }
    if (prev === "sing") stopSinging();
    // speech and song breathe by themselves: a held breath would drone under them
    if (m === "speak" || m === "sing") set({ hold: false });
    if (m === "beatbox") {
      // a beatboxer waits with the jaw nearly closed; the sounds bring their own breath
      set({ hold: false });
      poseBeforeBeat = { artic: get().artic, tipFree: get().tipFree };
      get().setArtic(beatReady(get().body));
      engine.setMic(get().mic);
    }
    if (usesWebHarmony(get(), prev) || usesWebHarmony(get())) engine.setWebHarmony(usesWebHarmony(get()));
    updateGate(get());
  },
  creature: "songbird",
  cparams: {},
  keyCall: null,
  setKeyCall: (id) => {
    set({ keyCall: id, heldNotes: [] });
    updateGate(get());
  },
  beat: { steps: parseBeat(FIRST_BEAT.text), bpm: FIRST_BEAT.bpm, swing: FIRST_BEAT.swing, playing: false, preset: FIRST_BEAT.name, follow: true, following: false, hostBpm: 0 },
  mic: true,
  bassNote: BASS_NOTE,
  setBeatSteps: (steps, preset = null) => {
    set((s) => ({ beat: { ...s.beat, steps, preset } }));
    engine.setBeat({ steps, preset });
  },
  toggleBeatStep: (i, id) => {
    const steps = get().beat.steps.slice();
    steps[i] = steps[i]?.id === id ? null : id === "m" ? { id, note: get().bassNote } : { id };
    get().setBeatSteps(steps);
  },
  setBeatTempo: (v) => {
    set((s) => ({ beat: { ...s.beat, ...v } }));
    engine.setBeat(v);
  },
  setBeatPlaying: (on) => {
    if (on === get().beat.playing) return;
    set((s) => ({ beat: { ...s.beat, playing: on } }));
    if (inPlugin) {
      engine.setBeat({ playing: on });
      return;
    }
    if (!on) {
      engine.setBeat({ playing: false });
      return;
    }
    void get()
      .start()
      .then(() => {
        const b = get().beat;
        // the audio didn't start: the beat isn't playing, so its button offers Play (a retry), not Stop
        if (!get().started) set((s) => ({ beat: { ...s.beat, playing: false } }));
        else if (b.playing) engine.setBeat({ steps: b.steps, bpm: b.bpm, swing: b.swing, playing: true });
      });
  },
  setBeatFollow: (on) => {
    set((s) => ({ beat: { ...s.beat, follow: on } }));
    engine.pluginFollowHost(on);
  },
  loadBeatPreset: (name) => {
    const p = BEAT_PRESETS.find((x) => x.name === name);
    if (!p) return;
    get().setBeatSteps(parseBeat(p.text), p.name);
    get().setBeatTempo({ bpm: p.bpm, swing: p.swing });
  },
  beatHit: (id) => {
    void get()
      .start()
      .then(() => {
        if (get().started) engine.beatHit(id, id === "m" ? get().bassNote : undefined);
      });
  },
  setMic: (on) => {
    set({ mic: on });
    if (inPlugin || get().mode === "beatbox") engine.setMic(on);
  },
  setCreature: (id) => {
    if (id === get().creature) return;
    set({ creature: id, keyCall: null, heldNotes: [] });
    if (get().mode === "bestiary") engine.setCreature(id, get().cparams[id]);
    updateGate(get());
  },
  setCParam: (key, v) => {
    const id = get().creature;
    set((s) => ({ cparams: { ...s.cparams, [id]: { ...(s.cparams[id] ?? {}), [key]: v } } }));
    engine.setCreatureParams({ [key]: v });
  },
  playCall: (id, pitch) => {
    void get()
      .start()
      .then(() => {
        if (get().started) engine.playCall(id, pitch);
      });
  },
  start: () => {
    if (get().started) return Promise.resolve();
    if (startPromise) return startPromise;
    set({ starting: true, startError: null });
    startPromise = (async () => {
      try {
        await engine.start();
        // anything set before audio existed was not delivered: send the whole state now
        sendState(get());
        set({ started: true, starting: false });
      } catch (e) {
        set({ starting: false, startError: e instanceof Error ? e.message : String(e) });
      } finally {
        startPromise = null;
      }
    })();
    return startPromise;
  },
  setBody: (b) => {
    session++;
    retireMidiHarmony();
    // the new voice starts without the old one's score: a sung note would hang
    if (get().mode === "sing") {
      stopSinging();
      if (!inPlugin) {
        discardMidiNotes();
        midiExpression.clear();
        localKeys.clear();
        set({ heldNotes: [] });
      }
    }
    const f0 = defaultF0(b);
    // nor does speech carry over (and the new voice's clock starts again from zero)
    if (get().mode === "speak") stopSpeaking();
    set((s) => ({ body: b, source: { ...s.source, f0 } }));
    engine.setBody(b);
  },
  previewBody: (b) => set({ body: b }),
  setSource: (v) => {
    set((s) => ({ source: { ...s.source, ...v } }));
    engine.setSource(v);
  },
  setArtic: (v, tipFree) => {
    set((s) => ({ artic: { ...s.artic, ...v }, tipFree: tipFree ?? s.tipFree }));
    engine.setArtic(v, tipFree);
  },
  setVolume: (v) => {
    set({ volume: v });
    engine.setVolume(v);
  },
  setHold: (h) => {
    set({ hold: h });
    updateGate(get());
  },
  toggleBreath: async () => {
    if (get().hold) return get().setHold(false);
    // on at once, so a second press while the audio starts turns it off again; switching tabs
    // meanwhile clears it as any switch does (setMode)
    get().setHold(true);
    await get().start();
    // the audio didn't start: nothing breathes, so the button offers Breathe (a retry) again
    if (!get().started) get().setHold(false);
  },
  noteOn: (midi, velocity = 96, expression, time) => {
    const fromSilence = get().heldNotes.length === 0 && !get().hold;
    if (usesWebExpression(get().mode)) {
      const shared = expression === undefined ? midiExpression.has(midi) : localKeys.has(midi);
      if (expression === undefined) localKeys.add(midi);
      else midiExpression.set(midi, expression);
      if (shared) {
        refreshNoteExpression(get(), midi);
        return;
      }
    }
    const held = get().heldNotes.filter((n) => n !== midi).concat(midi);
    set({ heldNotes: held });
    if (inPlugin) {
      // new hum steps take the last key played
      if (get().mode === "beatbox") set({ bassNote: midi });
      engine.pluginNote(midi, true, velocity);
      return;
    }
    const sound = (s: State) => {
      if (s.mode === "sing") singNoteOn(midi, velocity, s.body, expressionOf(midi), s.mpeSingHarmony, time);
      else if (s.mode === "bestiary") {
        const pp = creatureById(s.creature)?.params.find((p) => p.role === "pitch");
        const f = pp ? creatureKeyHz(midi, pp) : undefined;
        if (s.keyCall) s.playCall(s.keyCall, f);
        else if (pp && f) s.setCParam(pp.key, f);
      } else if (s.mode === "beatbox") {
        // keys hum a bass note under the beat (lips shut, nose open); new hum steps take it too
        set({ bassNote: midi });
        if (held.length === 1) s.setArtic({ lipAp: -0.25, velum: 0.9 });
        s.setSource({ f0: midiToHz(midi) });
      } else if (s.mode === "play") {
        const f0 = pitchPlay(midi, s.mpeHarmony && fromSilence);
        set((s) => ({ source: { ...s.source, f0 } }));
      } else s.setSource({ f0: midiToHz(midi) });
      updateGate(get());
    };
    const s = get();
    const press = ++pressSerial;
    pressOf.set(midi, press);
    // A sung note or creature call waits until audio exists. Sing uses the owners
    // still holding the pitch and does not register the pending strike twice.
    if (!s.started && (s.mode === "sing" || (s.mode === "bestiary" && s.keyCall))) {
      const sess = session;
      void s.start().then(() => {
        const t = get();
        if (!t.started || session !== sess || pressOf.get(midi) !== press) return;
        if (t.mode === "sing") sound(t);
        else t.noteOn(midi, velocity);
      });
      return;
    }
    sound(s);
  },
  noteOff: (midi, fromMIDI = false, zone) => {
    if (usesWebExpression(get().mode)) {
      if (fromMIDI) midiExpression.delete(midi);
      else localKeys.delete(midi);
      if (localKeys.has(midi) || midiExpression.has(midi)) {
        refreshNoteExpression(get(), midi);
        return;
      }
    }
    pressOf.delete(midi);
    const held = get().heldNotes.filter((n) => n !== midi);
    set({ heldNotes: held });
    if (inPlugin) {
      engine.pluginNote(midi, false);
      return;
    }
    const s = get();
    if (s.mode === "sing") {
      singNoteOff(midi, s.body, expressionOf, zone);
      return;
    }
    if (s.mode === "beatbox" && !held.length) s.setArtic({ lipAp: beatReady(s.body).lipAp, velum: NEUTRAL.velum });
    if (held.length) {
      // fall back to the most recent note still held (legato)
      const last = held[held.length - 1];
      if (s.mode === "play") {
        const f0 = pitchPlay(last);
        set((s) => ({ source: { ...s.source, f0 } }));
      } else if (s.mode !== "bestiary") s.setSource({ f0: midiToHz(last) });
      else if (!s.keyCall) {
        const pp = creatureById(s.creature)?.params.find((p) => p.role === "pitch");
        if (pp) s.setCParam(pp.key, creatureKeyHz(last, pp));
      }
    }
    if (s.mode === "play" && !held.length) engine.noteExpression();
    updateGate(get());
  },
  setView: (v) => set((s) => ({ view: { ...s.view, ...v } })),
  midi: { status: "off", inputs: [] },
  mpeHarmony: false,
  mpeSingHarmony: false,
  mpeHarmonyNote: null,
  mpeHarmonyPreparing: false,
  setMpeHarmony: (enabled) => {
    const s = get();
    if (!usesWebExpression(s.mode) || s.mpeHarmonyPreparing || enabled === usesWebHarmony(s)) return;
    if (enabled && (!mpeHarmonyAtRest(s) || (s.mode === "sing" && (!s.started || useSing.getState().playing)))) return;
    if (!enabled) retireMidiHarmony();
    if (s.mode === "play") set({ mpeHarmony: enabled });
    else set({ mpeSingHarmony: enabled });
    engine.setWebHarmony(enabled);
    if (enabled) void get().start();
  },
  useLighterMpeHarmonyAudio: () => {
    const s = get();
    if (!usesWebHarmony(s) || s.mpeHarmonyPreparing || !s.overloaded || !mpeHarmonyAtRest(s)) return;
    if (s.mode === "sing" && useSing.getState().playing) return;
    set({ mpeHarmonyPreparing: true });
    void engine.useLighterHarmonyAudio().finally(() => set({ mpeHarmonyPreparing: false }));
  },
  setMidi: (on) => {
    const noteOff = (n: number, zone?: MidiZone) => get().noteOff(n, true, zone);
    if (!on) {
      retireMidiHarmony();
      disconnectMidi();
      set({ midi: { status: "off", inputs: [] } });
      return;
    }
    set({ midi: { status: "connecting", inputs: [] } });
    // the click that connects is also the gesture that may start audio
    void get().start();
    connectMidi({
      noteOn: (n, v, expression, time) => {
        void get().start();
        get().noteOn(n, v, usesWebExpression(get().mode) ? expression : undefined, time);
      },
      noteOff,
      zoneSoundOff: (notes, zone) => {
        const s = get();
        if (!usesWebExpression(s.mode)) {
          for (const note of notes) noteOff(note);
          return;
        }
        const retired = new Set<number>();
        for (const note of notes) {
          if (!midiExpression.delete(note) || localKeys.has(note)) continue;
          pressOf.delete(note);
          retired.add(note);
        }
        const previous = s.heldNotes.at(-1);
        const heldNotes = retired.size ? s.heldNotes.filter((note) => !retired.has(note)) : s.heldNotes;
        if (retired.size) set({ heldNotes });
        if (s.mode === "sing") {
          singZoneSoundOff(zone, retired, s.body, expressionOf);
        } else if (previous !== undefined && retired.has(previous)) {
          engine.silencePrimary();
          const next = heldNotes.at(-1);
          if (next === undefined) engine.noteExpression(NEUTRAL_EXPRESSION, undefined, true);
          else {
            const f0 = pitchPlay(next, true);
            set((current) => ({ source: { ...current.source, f0 } }));
          }
          updateGate(get());
        }
      },
      expression: (n, expression) => {
        if (!midiExpression.has(n)) return;
        midiExpression.set(n, expression);
        refreshNoteExpression(get(), n);
      },
      damperEnabled: () => usesWebExpression(get().mode),
      harmonyPolicy: (time) => {
        const s = get();
        if (!usesWebHarmony(s)) return undefined;
        if (s.mode === "play") return "play";
        if (s.started) return sungHarmonyLead(time);
      },
      harmony: (event) => {
        if (event.type === "strike") {
          const s = get();
          const singing = s.mode === "sing";
          if (singing && !singHarmonyOn(event, s.body)) {
            retireMidiHarmony();
            return;
          }
          currentHarmony = { ...event, singing };
          set({ mpeHarmonyNote: event.note });
          if (!singing) {
            void s.start();
            engine.harmonyNote(event.contact, event.expression, midiToHz(event.note));
          }
        } else if (currentHarmony?.contact === event.contact) {
          if (event.type === "expression") {
            currentHarmony.expression = event.expression;
            engine.harmonyNote(event.contact, event.expression);
          } else {
            if (currentHarmony.singing) singHarmonyOff(event.contact, event.immediate);
            currentHarmony = undefined;
            set({ mpeHarmonyNote: null });
            engine.harmonyRelease(event.contact, event.immediate);
          }
        }
      },
      inputs: (inputs) => set({ midi: { status: "on", inputs } }),
    }).catch(() => {
      if (get().midi.status === "connecting") set({ midi: { status: "denied", inputs: [] } });
    });
  },
}));

engine.onStatus(() => useStore.setState({ lightAudio: engine.light, overloaded: engine.overloaded }));
// the lighter audio is a new engine: the phrase being sung or spoken is gone (the score was the
// old engine's), and the rest is sent again
engine.onRebuilt((phase) => {
  if (phase !== "ready") {
    session++;
    discardMidiNotes();
    midiExpression.clear();
    localKeys.clear();
    stopSinging();
    stopSpeaking();
    useStore.setState({ heldNotes: [] });
  }
  if (phase !== "retire") sendState(useStore.getState());
  if (phase === "ready") engine.flushParameters();
});
