/**
 * CHIMERA AudioWorklet processor: the Rust engine (wasm) on the audio thread.
 *
 * Messages map to engine calls as they arrive (between render quanta, on this thread), so their
 * order is the order they take effect. process() renders, measures load and posts fixed-size
 * telemetry (~60 Hz). If the engine traps (a bug), the processor outputs silence from then on and
 * reports once; the main thread may build a new node, which restarts playback state.
 */
import { writeGestures, writeSteps, fromUtf8, utf8, CONTROL_KEYS } from "../wasm/wire.ts";
import { TELE_HEADER, TELE_LABELS, decodeTelemetry, telemetryLength } from "./telemetry.ts";
import type { ToWorklet, FromWorklet, SungPitch, TelemetryMessage } from "./protocol.ts";
import type { BodyMix, CreatureTelemetry, HumanArtic, NoteExpression, VoiceSource } from "../wasm/types.ts";

// Minimal AudioWorkletGlobalScope typings
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

type Fn = (...a: number[]) => number;
type Exports = { memory: WebAssembly.Memory } & Record<string, Fn>;

const ARTIC_KEYS = CONTROL_KEYS.slice(0, 17);
const SOURCE_KEYS = ["f0", "glide", "pressure", "breathiness", "tension", "fry", "roughness", "vibratoDepth", "vibratoRate", "drift", "voiced", "brightness"];
/** gestures taken from one schedule message */
const MAX_GESTURES = 4000;
/** Size of each handle's output buffer (`MAX_RENDER` in chimera-wasm). */
const MAX_RENDER_FRAMES = 4096;
/** Bring the second voice in promptly and leave time for its breath to decay on release. */
const HARMONY_ATTACK_SECONDS = 0.018;
const HARMONY_RELEASE_SECONDS = 0.12;

/** What the engine says about the creature it switched to (crates/chimera-wasm/src/lib.rs). */
interface CreatureInfo {
  id: string;
  params: string[];
  calls: string[];
  tubes: { name: string; n: number }[];
  sources: string[];
}

class ChimeraProcessor extends AudioWorkletProcessor {
  private readonly x: Exports;
  private readonly h: number;
  private failed = false;
  private primarySilenced = false;
  private telemetryOn = true;
  private blocks = 0;
  private load = 0;
  private creature: CreatureInfo | null = null;
  private harmonyEnabled = false;
  private harmonyHandle = 0;
  private harmonyOutput: Float32Array | undefined;
  private harmonyContact: number | undefined;
  private harmonyScoreTag: number | undefined;
  private harmonyAnchor: { tag: number; frame: number } | undefined;
  private sungPitch: (Pick<SungPitch, "tag" | "start" | "ramp" | "releasePitch"> & {
    expressive: boolean;
    scheduledFrame: number;
    discarded?: boolean;
  }) | undefined;
  private harmonyStartFrame = 0;
  private renderedFrames = 0;
  private harmonyMix = 0;
  private harmonyArtic: Partial<HumanArtic> = {};
  private harmonyTipFree: boolean | undefined;
  private harmonySource: Partial<VoiceSource> = {};

  constructor(options: { processorOptions: { module: WebAssembly.Module } }) {
    super();
    this.x = new WebAssembly.Instance(options.processorOptions.module, {}).exports as unknown as Exports;
    this.h = this.x.engine_new(sampleRate);
    this.port.onmessage = (e: MessageEvent<ToWorklet>) => {
      if (this.failed) return;
      try {
        this.handle(e.data);
        this.bindHarmonyOutput();
      } catch (err) {
        this.fail(err);
      }
    };
    this.postReady();
  }

  private post(msg: FromWorklet): void {
    this.port.postMessage(msg);
  }

  private fail(err: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.post({ type: "error", message: `engine stopped: ${String(err)}` });
  }

  private get mem(): ArrayBuffer {
    return this.x.memory.buffer;
  }

  private body(): BodyMix {
    return { female: this.x.engine_body_female(this.h), child: this.x.engine_body_child(this.h) };
  }

  private postReady(): void {
    const x = this.x, h = this.h;
    this.post({ type: "ready", sampleRate, body: this.body(), nPh: x.engine_n_ph(h), nOr: x.engine_n_or(h), creature: this.creature?.id ?? "human" });
  }

  /** A JSON call on this instance's engine (non-real-time: creature switches). */
  private engineJson<T>(fn: string, args: Record<string, unknown>): T {
    const x = this.x;
    const bytes = utf8(JSON.stringify(args));
    const p = x.chimera_alloc(bytes.length);
    new Uint8Array(this.mem, p, bytes.length).set(bytes);
    const status = x[fn](this.h, p, bytes.length);
    x.chimera_free(p, bytes.length);
    const v = JSON.parse(fromUtf8(new Uint8Array(this.mem, x.chimera_result_ptr(), x.chimera_result_len())));
    if (status !== 0) throw new Error(v.error);
    return v as T;
  }

  /** The engine's value area, cleared to NaN ("unchanged"). */
  private values(h = this.h): Float64Array {
    return new Float64Array(this.mem, this.x.engine_values(h), 32).fill(NaN);
  }

  private setArtic(h: number, values: Partial<HumanArtic>, tipFree?: boolean): void {
    const v = this.values(h);
    for (const [k, val] of Object.entries(values)) {
      const i = ARTIC_KEYS.indexOf(k as never);
      if (i >= 0 && typeof val === "number") v[i] = val;
    }
    this.x.engine_set_artic(h, tipFree === undefined ? 2 : tipFree ? 1 : 0);
  }

  private setSource(h: number, values: Partial<VoiceSource>): void {
    const v = this.values(h);
    for (const [k, val] of Object.entries(values)) {
      const i = SOURCE_KEYS.indexOf(k);
      if (i >= 0) v[i] = typeof val === "boolean" ? (val ? 1 : 0) : (val as number);
    }
    this.x.engine_set_source(h);
  }

  private setExpression(h: number, expression: NoteExpression, f0?: number, reset?: boolean): void {
    if (f0 !== undefined) {
      this.values(h)[0] = f0;
      this.x.engine_set_source(h);
    }
    this.x.engine_set_note_bend(h, expression.bend);
    this.x.engine_set_note_expression(h, expression.pressure, expression.slide, reset ? 1 : 0);
  }

  private setSungExpression(expression: NoteExpression, pitch?: Pick<SungPitch, "tag" | "start">, prefixCount = 0, prefixEnd = 0): boolean {
    const changed = this.x.engine_set_sung_bend(this.h, expression.bend, pitch?.tag ?? NaN, pitch?.start ?? NaN, prefixCount, prefixEnd) !== 0;
    this.x.engine_set_note_expression(this.h, expression.pressure, expression.slide, 0);
    return changed;
  }

  private unheardSungPitch(pitch: NonNullable<typeof this.sungPitch>): boolean {
    return this.renderedFrames === pitch.scheduledFrame || this.x.engine_clock(this.h) < pitch.ramp;
  }

  private prepareHarmony(enabled: boolean): void {
    this.harmonyEnabled = enabled;
    if (!enabled) {
      this.stopHarmony(true);
      this.harmonyAnchor = undefined;
      return;
    }
    if (this.harmonyHandle) return;
    const h = this.harmonyHandle = this.x.engine_new(sampleRate);
    const body = this.body();
    if (body.female || body.child) this.x.engine_set_body(h, body.female, body.child);
    this.setArtic(h, this.harmonyArtic, this.harmonyTipFree);
    this.setSource(h, this.harmonySource);
  }

  /** Control messages can grow WASM memory. Refresh the view before rendering again. */
  private bindHarmonyOutput(): void {
    if (!this.harmonyHandle || this.harmonyOutput?.buffer === this.mem) return;
    const output = this.x.engine_render(this.harmonyHandle, 0);
    this.harmonyOutput = new Float32Array(this.mem, output, MAX_RENDER_FRAMES);
  }

  private stopHarmony(immediate?: boolean): void {
    const h = this.harmonyHandle;
    if (h) this.x.engine_set_gate(h, 0);
    if (this.harmonyScoreTag !== undefined) {
      if (immediate) this.x.engine_stop_speech(h);
      else {
        this.x.engine_release(h, this.harmonyScoreTag);
        this.x.engine_release(h, this.harmonyScoreTag + 1);
      }
    }
    this.harmonyScoreTag = undefined;
    this.harmonyContact = undefined;
    if (immediate) this.harmonyMix = 0;
  }

  private applyHarmony(m: Extract<ToWorklet, { type: "harmonyNote" | "singHarmonyNote" }>): void {
    if (!this.harmonyEnabled) return;
    const h = this.harmonyHandle;
    if (m.f0 === undefined) {
      if (this.harmonyContact === m.contact) this.setExpression(h, m.expression);
      return;
    }
    const anchor = this.harmonyAnchor;
    if (m.type === "singHarmonyNote" && anchor?.tag !== m.anchorTag) return;
    const free = this.harmonyContact === undefined;
    this.harmonyContact = m.contact;
    if (free) this.x.engine_set_note_expression(h, 0, 0, 1);
    this.setExpression(h, m.expression, m.f0);
    if (free) this.x.engine_snap_pitch(h);
    if (m.type === "singHarmonyNote" && anchor) {
      this.x.engine_set_gate(h, 0);
      const n = writeGestures(this.mem, this.x.engine_records(h), m.gestures, MAX_GESTURES);
      // A contact arriving after the onset joins the nucleus now without replaying the lead-in.
      this.harmonyStartFrame = Math.max(this.renderedFrames, anchor.frame);
      const lead = (this.harmonyStartFrame - this.renderedFrames) / sampleRate - m.nucleus;
      this.x.engine_schedule(h, n, lead, 1);
      this.harmonyScoreTag = m.tag;
    } else this.x.engine_set_gate(h, 1);
  }

  private handle(m: ToWorklet): void {
    const x = this.x, h = this.h;
    switch (m.type) {
      case "body":
        this.harmonyAnchor = undefined;
        this.sungPitch = undefined;
        this.primarySilenced = false;
        x.engine_set_body(h, m.body.female, m.body.child);
        if (this.harmonyHandle) {
          this.stopHarmony(true);
          x.engine_set_body(this.harmonyHandle, m.body.female, m.body.child);
        }
        this.postReady();
        break;
      case "artic": {
        this.setArtic(h, m.values, m.tipFree);
        Object.assign(this.harmonyArtic, m.values);
        this.harmonyTipFree = m.tipFree ?? this.harmonyTipFree;
        if (this.harmonyHandle) this.setArtic(this.harmonyHandle, m.values, m.tipFree);
        break;
      }
      case "source": {
        this.setSource(h, m.values);
        const { f0: _pitch, ...authored } = m.values;
        Object.assign(this.harmonySource, authored);
        if (this.harmonyHandle) this.setSource(this.harmonyHandle, authored);
        break;
      }
      case "noteExpression":
        if (m.reset) {
          if (this.sungPitch?.releasePitch !== undefined) x.engine_release(h, this.sungPitch.releasePitch);
          this.sungPitch = undefined;
        }
        this.setExpression(h, m.expression, m.f0, m.reset);
        if (m.snap) x.engine_snap_pitch(h);
        break;
      case "sungExpression": {
        const pitch = this.sungPitch;
        const changed = this.setSungExpression(m.expression, pitch);
        if (changed && pitch) {
          pitch.expressive = true;
          if (pitch.releasePitch !== undefined) x.engine_release_sung_pitch(h, pitch.releasePitch, pitch.ramp, 1);
        }
        break;
      }
      case "prepareHarmony":
        this.prepareHarmony(m.enabled);
        break;
      case "harmonyNote":
      case "singHarmonyNote":
        this.applyHarmony(m);
        break;
      case "harmonyRelease":
        if (this.harmonyContact === m.contact) this.stopHarmony(m.immediate);
        break;
      case "gate":
        x.engine_set_gate(h, m.level);
        if (m.level > 0) this.primarySilenced = false;
        break;
      case "silencePrimary":
        x.engine_cut_human_voice(h);
        this.primarySilenced = true;
        this.harmonyAnchor = undefined;
        this.sungPitch = undefined;
        break;
      case "telemetry":
        this.telemetryOn = m.enabled;
        break;
      case "schedule": {
        const prior = this.sungPitch;
        if (prior?.discarded && m.sungCoda === prior.tag) break;
        // planning happened on the main thread; the engine shifts the gestures onto its clock
        const n = writeGestures(this.mem, x.engine_records(h), m.gestures, MAX_GESTURES);
        if (n > 0) this.primarySilenced = false;
        const lead = m.lead ?? 0.03;
        const pitch = m.sungPitch;
        let releasePitch = pitch?.releasePitch;
        let expressive = false;
        if (pitch) {
          const ramp = x.engine_clock(h) + lead + pitch.ramp;
          const superseded = prior && releasePitch === prior.tag && this.unheardSungPitch(prior) && (prior.expressive || pitch.expression.bend !== 0);
          if (releasePitch === undefined && prior?.releasePitch !== undefined) x.engine_release(h, prior.releasePitch);
          if (pitch.releaseArtic !== undefined) x.engine_release(h, pitch.releaseArtic);
          const changed = this.setSungExpression(pitch.expression, undefined, superseded ? n : 0, pitch.start);
          expressive = !!superseded || changed || pitch.expression.bend !== 0;
          if (superseded) {
            // A key whose own pitch ramp never began cannot supply the next off-glide.
            x.engine_release_sung_pitch(h, prior.tag, 0, 2);
            releasePitch = prior.releasePitch;
            if (releasePitch !== undefined) x.engine_release_sung_pitch(h, releasePitch, ramp, 1);
          } else if (releasePitch !== undefined) {
            if (changed) x.engine_release_sung_pitch(h, releasePitch, ramp, 0);
            else x.engine_release(h, releasePitch);
          }
        }
        const off = x.engine_schedule(h, n, lead, m.replace ? 1 : 0);
        if (pitch) this.sungPitch = { tag: pitch.tag, start: off + pitch.start, ramp: off + pitch.ramp, releasePitch, expressive, scheduledFrame: this.renderedFrames };
        else if (m.replace) this.sungPitch = undefined;
        const anchor = m.harmonyAnchor;
        this.harmonyAnchor = anchor ? { tag: anchor.tag, frame: this.renderedFrames + Math.ceil((lead + anchor.nucleus) * sampleRate) } : undefined;
        if (m.segments.length) this.post({ type: "planned", id: m.id, t0: off, end: m.end + off, segments: m.segments.map((s) => ({ ...s, t0: s.t0 + off, t1: s.t1 + off })) });
        break;
      }
      case "stopSpeech":
        x.engine_stop_speech(h);
        this.harmonyAnchor = undefined;
        this.sungPitch = undefined;
        break;
      case "release": {
        const pitch = this.sungPitch;
        if (pitch?.expressive && m.tag === pitch.tag && this.unheardSungPitch(pitch)) {
          x.engine_release_sung_pitch(h, pitch.tag, 0, 2);
          if (pitch.releasePitch !== undefined) x.engine_release(h, pitch.releasePitch);
          pitch.discarded = true;
        } else x.engine_release(h, m.tag);
        break;
      }
      case "beat": {
        if (m.playing) this.primarySilenced = false;
        const n = m.steps ? writeSteps(this.mem, x.engine_records(h), m.steps) : 0;
        x.engine_set_beat(h, m.steps ? 1 : 0, n, m.bpm ?? NaN, m.swing ?? NaN, m.playing === undefined ? 2 : m.playing ? 1 : 0);
        break;
      }
      case "beatHit":
        this.primarySilenced = false;
        writeSteps(this.mem, x.engine_records(h), [{ id: m.id, note: m.note, accent: m.accent }]);
        x.engine_beat_hit(h);
        break;
      case "creature":
        this.stopHarmony(true);
        this.sungPitch = undefined;
        this.primarySilenced = false;
        this.creature = m.id === "human" ? (x.engine_set_human(h), null) : this.engineJson<CreatureInfo>("engine_set_creature", { id: m.id, params: m.params ?? {} });
        this.postReady();
        break;
      case "cparams": {
        const c = this.creature;
        if (!c) break;
        for (const [k, val] of Object.entries(m.values)) {
          const i = c.params.indexOf(k);
          if (i >= 0) x.engine_creature_param(h, i, val);
        }
        break;
      }
      case "call": {
        const i = this.creature ? this.creature.calls.indexOf(m.id) : -1;
        if (i >= 0) x.engine_play_call(h, i, m.pitch ?? NaN, m.amp ?? NaN);
        break;
      }
      case "stopCall":
        x.engine_stop_call(h);
        break;
    }
  }

  private mixHarmony(out: Float32Array): void {
    const playing = this.harmonyContact !== undefined;
    if (!playing && this.harmonyMix === 0) return;
    const extra = this.harmonyOutput;
    if (!extra || extra.buffer !== this.mem || out.length > extra.length) return;
    const start = this.harmonyScoreTag === undefined ? 0 : Math.max(0, this.harmonyStartFrame - this.renderedFrames);
    this.x.engine_render(this.harmonyHandle, out.length);
    const step = 1 / (sampleRate * (playing ? HARMONY_ATTACK_SECONDS : HARMONY_RELEASE_SECONDS));
    for (let i = 0; i < out.length; i++) {
      const target = playing && i >= start ? 1 : 0;
      this.harmonyMix += Math.max(-step, Math.min(step, target - this.harmonyMix));
      if (this.harmonyMix === 0) continue;
      out[i] = (out[i] + extra[i] * this.harmonyMix) / (1 + this.harmonyMix);
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const ch0 = out[0];
    if (this.failed) {
      for (const ch of out) ch.fill(0);
      return true;
    }
    const t0 = Date.now();
    try {
      const p = this.x.engine_render(this.h, ch0.length);
      // The model's moving walls can radiate after pressure is cleared. Suppress only
      // the retired primary until a new sounding action is received.
      if (this.primarySilenced) ch0.fill(0);
      else ch0.set(new Float32Array(this.mem, p, ch0.length));
      this.mixHarmony(ch0);
    } catch (err) {
      ch0.fill(0);
      this.fail(err);
    }
    for (let c = 1; c < out.length; c++) out[c].set(ch0);
    this.renderedFrames += ch0.length;
    const dt = Date.now() - t0;
    const budget = (ch0.length / sampleRate) * 1000;
    this.load += 0.05 * (dt / budget - this.load);
    if (this.telemetryOn && !this.failed && ++this.blocks % 6 === 0) {
      try {
        if (this.creature) this.post({ type: "ctelemetry", t: this.creatureTelemetry(this.creature), load: this.load });
        else this.post(this.humanTelemetry());
      } catch (err) {
        this.fail(err);
      }
    }
    return true;
  }

  /** The human voice's telemetry block → the message the UI reads. */
  private humanTelemetry(): TelemetryMessage {
    const x = this.x, h = this.h;
    const p = x.engine_telemetry(h);
    const block = new Float64Array(this.mem, p, telemetryLength(new Float64Array(this.mem, p, TELE_HEADER)));
    const { t, nPh, nOr } = decodeTelemetry(block, new Uint8Array(this.mem, x.engine_tele_labels(h), TELE_LABELS));
    return {
      type: "telemetry",
      t,
      load: this.load,
      body: this.body(),
      nPh,
      nOr,
      beatStep: x.engine_beat_step(h),
    };
  }

  /** A creature's telemetry block → the message the UI reads (names from the switch's info). */
  private creatureTelemetry(c: CreatureInfo): CreatureTelemetry {
    const x = this.x, h = this.h;
    const len = 4 + c.params.length + c.tubes.reduce((s, t) => s + 2 * t.n, 0) + c.sources.length;
    const b = new Float64Array(this.mem, x.engine_creature_telemetry(h), len);
    const [gate, outRms, clock, call] = b;
    let o = 4;
    const params: Record<string, number> = {};
    for (const k of c.params) params[k] = b[o++];
    const tubes: CreatureTelemetry["tubes"] = {};
    for (const t of c.tubes) {
      const areas = Float32Array.from(b.subarray(o, (o += t.n)));
      const rms = Float32Array.from(b.subarray(o, (o += t.n)));
      tubes[t.name] = { areas, rms };
    }
    const source: Record<string, number> = {};
    for (const k of c.sources) source[k] = b[o++];
    return { kind: "creature", id: c.id, params, gate, outRms, clock, tubes, source, call: call >= 0 ? c.calls[call] : null };
  }
}

registerProcessor("chimera", ChimeraProcessor);
