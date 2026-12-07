import { useEffect, useId, useRef, useState } from "react";
import { mpeHarmonyAtRest, useStore } from "../store.ts";
import { midiSupported, setMidiMpeFallback, type MidiInputStatus, type MidiMpeFallback } from "../midi.ts";
import { nearestBody, type BodyMix } from "../body.ts";
import { ensureDictionary, useSing } from "../singing.ts";
import { Menu } from "./Controls.tsx";
import { Chip, Screen } from "./Screen.tsx";

/** Computer-keyboard layout: two rows like a piano (A W S E D F T G Y H U J K O L P ;). */
const KEYMAP: Record<string, number> = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15, ";": 16 };
const BASES: Record<string, number> = { male: 48, female: 57, child: 60 };
/** the lowest key, from the nearest preset body (so the keys stay on whole octaves of C/A) */
const BASE = (b: BodyMix) => BASES[nearestBody(b)];

function clampOctave(base: number, octave: number, keyCount: number): number {
  const highestOctave = Math.floor((127 - base - (keyCount - 1)) / 12);
  return Math.max(-2, Math.min(octave, 2, highestOctave));
}

const NOTES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
export const midiNoteName = (note: number) => `${NOTES[((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`;

/** Play, Sing and Beatbox share one card and keep their mode-specific note routing in the store. */
export function PerformanceKeys() {
  const pitch = useStore((s) => s.source.f0);
  const bass = useStore((s) => s.bassNote);
  const next = useSing((s) => (s.playing ? null : (s.syllables[s.cursor]?.text ?? null)));
  const mode = useStore((s) => s.mode);
  const midi = useStore((s) => s.midi);
  const [mpeOpen, setMpeOpen] = useState(false);
  const mpeSettingsId = useId();
  const hasMpeSettings = (mode === "play" || mode === "sing") && midi.status === "on" && midi.inputs.length > 0;
  useEffect(ensureDictionary, []);

  return (
    <Screen
      className="s-keys performance-keys"
      title="Keys"
      lead={<span className="key-readout">Voice pitch {Math.round(pitch)} Hz</span>}
      tools={
        <>
          <span className="key-readout">Bass · Hum note {midiNoteName(bass)}</span>
          {next && <span className="key-readout">Next: {next}</span>}
          <MidiButton />
          {hasMpeSettings && (
            <Chip className="midi-chip" toggle={false} on={mpeOpen} aria-expanded={mpeOpen} aria-controls={mpeSettingsId}
                  onClick={() => setMpeOpen(!mpeOpen)}>MPE setup</Chip>
          )}
        </>
      }
    >
      {hasMpeSettings && <MpeSettings id={mpeSettingsId} hidden={!mpeOpen} inputs={midi.inputs} />}
      <Keys keyCount={49} showLabels />
    </Screen>
  );
}

const MPE_FALLBACKS: { value: MidiMpeFallback; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "lower", label: "MPE Lower" },
  { value: "upper", label: "MPE Upper" },
];

function MpeSettings({ id, hidden, inputs }: { id: string; hidden: boolean; inputs: MidiInputStatus[] }) {
  const mode = useStore((s) => s.mode);
  const harmonize = useStore((s) => s.mode === "play" ? s.mpeHarmony : s.mpeSingHarmony);
  const ready = useStore((s) => s.started);
  const singingTune = useSing((s) => mode === "sing" && s.playing !== null);
  const atRest = useStore(mpeHarmonyAtRest);
  const preparing = useStore((s) => s.mpeHarmonyPreparing);
  const canRecover = useStore((s) => s.overloaded && !s.lightAudio);
  const setHarmonize = useStore((s) => s.setMpeHarmony);
  const useLighter = useStore((s) => s.useLighterMpeHarmonyAudio);
  return (
    <div id={id} className="mpe-settings" role="group" aria-label="MPE setup" hidden={hidden}>
      <p>Choose a zone if your keyboard does not announce it. Auto uses your keyboard’s settings.</p>
      <ul>
        {inputs.map(({ id, name, fallback, deviceZone }) => {
          const zones = [];
          if (deviceZone?.lower) zones.push(`Lower: ${deviceZone.lower}`);
          if (deviceZone?.upper) zones.push(`Upper: ${deviceZone.upper}`);
          return (
            <li key={id}>
              <span>{name}</span>
              {deviceZone ? <output>{zones.join(" · ") || "MPE off"} (from keyboard)</output> : (
                <Menu label={`MPE zone for ${name}`} value={fallback} options={MPE_FALLBACKS} onChange={(zone) => setMidiMpeFallback(id, zone)} />
              )}
            </li>
          );
        })}
      </ul>
      {(mode === "play" || mode === "sing") && (
        <div className="mpe-harmony">
          <Chip className="midi-chip" on={harmonize} disabled={preparing || (!harmonize && (!atRest || singingTune || (mode === "sing" && !ready)))}
                title={atRest ? undefined : "Release keys and turn off Breathe to prepare two voices"}
                onClick={() => setHarmonize(!harmonize)}>Two MPE voices</Chip>
          {harmonize && canRecover && !preparing && (
            <Chip className="midi-chip" toggle={false} disabled={!atRest || singingTune} onClick={useLighter}>Use lighter audio</Chip>
          )}
          {preparing && <span role="status">Preparing lighter audio…</span>}
        </div>
      )}
    </div>
  );
}

export function Keys({ keyCount = 25, showLabels = false }: { keyCount?: number; showLabels?: boolean } = {}) {
  const body = useStore((s) => s.body);
  const held = useStore((s) => s.heldNotes);
  const harmonyNote = useStore((s) => s.mpeHarmonyNote);
  const noteOn = useStore((s) => s.noteOn);
  const noteOff = useStore((s) => s.noteOff);
  const start = useStore((s) => s.start);
  // the key handler reads the ref (it is set up once); the state redraws the keys on Z and X
  const octave = useRef(0);
  const [shownOctave, setShownOctave] = useState(0);
  const baseNote = BASE(body);
  const base = baseNote + clampOctave(baseNote, shownOctave, keyCount) * 12;

  useEffect(() => {
    octave.current = clampOctave(baseNote, octave.current, keyCount);
    setShownOctave(octave.current);
  }, [baseNote, keyCount]);
  /**
   * on-screen key held by a pointer → the note it played, released when that pointer lifts
   * anywhere: Z, X or a body change can redraw the keys under a held finger and drop its button
   */
  const byPointer = useRef(new Map<number, number>());

  useEffect(() => {
    /** pressed key → the note it played (released as that note, whatever the body or octave now) */
    const down = new Map<string, number>();
    const onDown = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement;
      if (target instanceof Element && target.closest("select, .beat-pattern")) return;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        if ((target as HTMLInputElement).type !== "range" && (target as HTMLInputElement).type !== "checkbox") return;
      }
      const k = e.key.toLowerCase();
      const baseNote = BASE(useStore.getState().body);
      const currentOctave = clampOctave(baseNote, octave.current, keyCount);
      if (k === "z" || k === "x") {
        octave.current = clampOctave(baseNote, currentOctave + (k === "z" ? -1 : 1), keyCount);
        setShownOctave(octave.current);
      }
      if (!(k in KEYMAP) || down.has(k)) return;
      const midi = baseNote + currentOctave * 12 + KEYMAP[k];
      down.set(k, midi);
      void start();
      noteOn(midi);
      e.preventDefault();
    };
    const onUp = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const midi = down.get(k);
      if (midi === undefined) return;
      down.delete(k);
      noteOff(midi);
    };
    const onBlur = () => {
      for (const midi of down.values()) noteOff(midi);
      down.clear();
    };
    const onPointerUp = (e: PointerEvent) => {
      const midi = byPointer.current.get(e.pointerId);
      if (midi === undefined) return;
      byPointer.current.delete(e.pointerId);
      noteOff(midi);
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [keyCount, noteOn, noteOff, start]);

  const notes = Array.from({ length: keyCount }, (_, i) => base + i);
  const isBlack = (m: number) => [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
  const whites = notes.filter((m) => !isBlack(m));
  const blackWidth = (showLabels ? (62 / 73) * 100 : 33) / whites.length;
  const label = (midi: number) => showLabels && <span className="key-note" aria-hidden="true">{midiNoteName(midi).replace("♯", "#")}</span>;
  const press = (m: number) => (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    byPointer.current.set(e.pointerId, m);
    void start();
    noteOn(m);
  };
  return (
    <div className="keys-row">
      <div className="keys" data-layout="layered" aria-label="Keyboard. Computer keys A to semicolon play notes; Z and X change octave.">
        <div className="white-row">
          {whites.map((m) => (
            <button key={m} className={`key white${held.includes(m) || harmonyNote === m ? " down" : ""}`} onPointerDown={press(m)}
                    aria-label={`Note ${m}`} aria-description={showLabels ? midiNoteName(m) : undefined}>
              {label(m)}
            </button>
          ))}
        </div>
        <div className="black-row">
          {whites.map((m, i) => {
            const b = m + 1;
            const hasBlack = isBlack(b) && i < whites.length - 1;
            return hasBlack ? (
              <button key={b} className={`key black${held.includes(b) || harmonyNote === b ? " down" : ""}`}
                      style={{ left: `${((i + 1) / whites.length) * 100}%`, width: `${blackWidth}%` }}
                      onPointerDown={press(b)} aria-label={`Note ${b}`}
                      aria-description={showLabels ? midiNoteName(b) : undefined}>
                {label(b)}
              </button>
            ) : null;
          })}
        </div>
      </div>
    </div>
  );
}

/** Connect a MIDI keyboard (a chip in the keys screen's header); says what is connected. */
export function MidiButton() {
  const midi = useStore((s) => s.midi);
  const setMidi = useStore((s) => s.setMidi);
  if (!midiSupported()) return null;
  const on = midi.status === "on";
  const status =
    midi.status === "connecting"
      ? "Connecting…"
      : midi.status === "denied"
        ? "Blocked by the browser"
        : on
          ? midi.inputs.length
            ? midi.inputs.map(({ name }) => name).join(", ")
            : "Plug one in"
          : "Off";
  return (
    <Chip on={on} onClick={() => setMidi(!on)} className="midi-chip" title={`MIDI keyboard: ${status}. ${on ? "Press to disconnect." : "Press to connect (the browser asks for access)."}`}>
      MIDI{midi.status === "off" ? "" : `: ${status}`}
    </Chip>
  );
}
