/**
 * Test harness for the wasm engine in bun: loads the build (`bun run wasm`) for the main-thread
 * facade, and runs separate engine instances the way the AudioWorklet does.
 */
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { initChimera } from "../src/wasm/chimera.ts";
import { writeGestures, fromUtf8 } from "../src/wasm/wire.ts";
import type { Gesture, NoteExpression } from "../src/wasm/types.ts";
import type { SungPitch } from "../src/worklet/protocol.ts";

export const WASM_PATH = fileURLToPath(new URL("../src/wasm/chimera.wasm", import.meta.url));
const bytes = readFileSync(WASM_PATH);
export const wasmModule = new WebAssembly.Module(bytes);

/** Load the engine for the main-thread facade (src/wasm/engine.ts can be imported after this). */
export function initEngine(): Promise<void> {
  return initChimera(bytes);
}

type Fn = (...a: number[]) => number;
type Exports = { memory: WebAssembly.Memory } & Record<string, Fn>;

/** A human voice through the engine's audio-thread ABI (its own instance, as in the worklet). */
export class WasmVoice {
  private readonly x: Exports;
  private readonly h: number;
  private sungPitch?: Pick<SungPitch, "tag" | "start" | "ramp" | "releasePitch"> & {
    expressive: boolean;
    scheduledFrame: number;
    discarded?: boolean;
  };
  private renderedFrames = 0;
  constructor(readonly fs = 48000) {
    this.x = new WebAssembly.Instance(wasmModule, {}).exports as unknown as Exports;
    this.h = this.x.engine_new(fs);
  }
  get clock(): number {
    return this.x.engine_clock(this.h);
  }
  private unheardSungPitch(pitch: NonNullable<typeof this.sungPitch>): boolean {
    return this.renderedFrames === pitch.scheduledFrame || this.clock < pitch.ramp;
  }
  schedule(gestures: readonly Gesture[], lead: number, replace = false, sungPitch?: SungPitch, sungCoda?: number): number {
    const prior = this.sungPitch;
    if (prior?.discarded && sungCoda === prior.tag) return this.clock;
    const n = writeGestures(this.x.memory.buffer, this.x.engine_records(this.h), gestures, 4000);
    let releasePitch = sungPitch?.releasePitch;
    let expressive = false;
    if (sungPitch) {
      const ramp = this.clock + lead + sungPitch.ramp;
      const superseded = prior && releasePitch === prior.tag && this.unheardSungPitch(prior) && (prior.expressive || sungPitch.expression.bend !== 0);
      if (releasePitch === undefined && prior?.releasePitch !== undefined) this.release(prior.releasePitch);
      if (sungPitch.releaseArtic !== undefined) this.release(sungPitch.releaseArtic);
      const { bend, pressure, slide } = sungPitch.expression;
      const changed = this.x.engine_set_sung_bend(this.h, bend, NaN, NaN, superseded ? n : 0, sungPitch.start) !== 0;
      this.x.engine_set_note_expression(this.h, pressure, slide, 0);
      expressive = !!superseded || changed || bend !== 0;
      if (superseded) {
        this.x.engine_release_sung_pitch(this.h, prior.tag, 0, 2);
        releasePitch = prior.releasePitch;
        if (releasePitch !== undefined) this.x.engine_release_sung_pitch(this.h, releasePitch, ramp, 1);
      } else if (releasePitch !== undefined) {
        if (changed) this.x.engine_release_sung_pitch(this.h, releasePitch, ramp, 0);
        else this.release(releasePitch);
      }
    }
    const off = this.x.engine_schedule(this.h, n, lead, replace ? 1 : 0);
    if (sungPitch) this.sungPitch = { tag: sungPitch.tag, start: off + sungPitch.start, ramp: off + sungPitch.ramp, releasePitch, expressive, scheduledFrame: this.renderedFrames };
    else if (replace) this.sungPitch = undefined;
    return off;
  }
  release(tag: number): void {
    const pitch = this.sungPitch;
    if (pitch?.expressive && tag === pitch.tag && this.unheardSungPitch(pitch)) {
      this.x.engine_release_sung_pitch(this.h, tag, 0, 2);
      if (pitch.releasePitch !== undefined) this.x.engine_release(this.h, pitch.releasePitch);
      pitch.discarded = true;
    } else this.x.engine_release(this.h, tag);
  }
  stop(): void {
    this.x.engine_stop_speech(this.h);
    this.sungPitch = undefined;
  }
  cutSound(): void {
    this.x.engine_cut_human_voice(this.h);
    this.sungPitch = undefined;
  }
  noteExpression(expression: NoteExpression, reset = false): void {
    if (reset) {
      if (this.sungPitch?.releasePitch !== undefined) this.release(this.sungPitch.releasePitch);
      this.sungPitch = undefined;
    }
    this.x.engine_set_note_bend(this.h, expression.bend);
    this.x.engine_set_note_expression(this.h, expression.pressure, expression.slide, Number(reset));
  }
  sungExpression(expression: NoteExpression): boolean {
    const changed = this.x.engine_set_sung_bend(this.h, expression.bend, this.sungPitch?.tag ?? NaN, this.sungPitch?.start ?? NaN, 0, 0) !== 0;
    this.x.engine_set_note_expression(this.h, expression.pressure, expression.slide, 0);
    if (changed && this.sungPitch) {
      this.sungPitch.expressive = true;
      if (this.sungPitch.releasePitch !== undefined) this.x.engine_release_sung_pitch(this.h, this.sungPitch.releasePitch, this.sungPitch.ramp, 1);
    }
    return changed;
  }
  setGate(level: number): void {
    this.x.engine_set_gate(this.h, level);
  }
  /** Source values by name (crates/chimera-wasm engine_set_source order). */
  setSource(values: Record<string, number | boolean>): void {
    const keys = ["f0", "glide", "pressure", "breathiness", "tension", "fry", "roughness", "vibratoDepth", "vibratoRate", "drift", "voiced", "brightness"];
    const v = new Float64Array(this.x.memory.buffer, this.x.engine_values(this.h), 32).fill(NaN);
    for (const [k, val] of Object.entries(values)) v[keys.indexOf(k)] = typeof val === "boolean" ? (val ? 1 : 0) : val;
    this.x.engine_set_source(this.h);
  }
  render(n: number): Float32Array {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 128) {
      const m = Math.min(128, n - i);
      out.set(new Float32Array(this.x.memory.buffer, this.x.engine_render(this.h, m), m), i);
    }
    this.renderedFrames += n;
    return out;
  }
  /** f0, voicing and the oral tube's areas now (resets the telemetry's RMS measurements). */
  state(): { f0: number; voicing: number; pressure: number; orAreas: Float64Array } {
    const p = this.x.engine_telemetry(this.h);
    const head = new Float64Array(this.x.memory.buffer, p, 16);
    const [nArtic, nPh, nOr] = [head[11], head[12], head[13]];
    const orAreas = new Float64Array(this.x.memory.buffer, p + 8 * (16 + nArtic + nPh), nOr).slice();
    return { f0: head[3], voicing: head[4], pressure: head[5], orAreas };
  }
  /** The gesture score (times on the voice clock). */
  score(): Gesture[] {
    this.x.engine_score_json(this.h);
    return JSON.parse(fromUtf8(new Uint8Array(this.x.memory.buffer, this.x.chimera_result_ptr(), this.x.chimera_result_len())));
  }
}
