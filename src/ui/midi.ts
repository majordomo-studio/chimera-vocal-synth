/**
 * Web MIDI keyboards: the voice hears one note per pitch across connected inputs. A physical
 * owner takes precedence over a pedal-held owner without a second strike or lyric advance.
 */
import { inPlugin } from "../audio/pluginBridge.ts";
import type { NoteExpression } from "../wasm/types.ts";

export type MidiStatus = "off" | "connecting" | "on" | "unsupported" | "denied";
export type MidiMpeFallback = "auto" | "lower" | "upper";
/** Identity of one zone on one connection. Reconnecting creates a new identity. */
export type MidiZone = symbol;

export interface MidiInputStatus {
  id: string;
  name: string;
  fallback: MidiMpeFallback;
  deviceZone?: { lower: number; upper: number };
}

export type MidiHarmonyEvent =
  | { type: "strike"; contact: number; note: number; velocity: number; expression: NoteExpression }
  | { type: "expression"; contact: number; expression: NoteExpression }
  | { type: "release"; contact: number; immediate?: boolean };

export interface MidiHandlers {
  noteOn: (note: number, velocity: number, expression: NoteExpression, time: number) => void;
  noteOff: (note: number, zone?: MidiZone) => void;
  /** A zone panic and any primary pitches whose last MIDI owner it retired. */
  zoneSoundOff?: (notes: readonly number[], zone: MidiZone) => void;
  expression?: (note: number, values: NoteExpression) => void;
  damperEnabled?: () => boolean;
  /** Play may harmonize a held or sustained note. Sing names the physically held lead pitch. */
  harmonyPolicy?: (time: number) => "play" | number | undefined;
  harmony?: (event: MidiHarmonyEvent) => void;
  /** Connected inputs and their current zone configuration. */
  inputs: (inputs: MidiInputStatus[]) => void;
}

/** The plugin gets its MIDI from the host. */
export const midiSupported = (): boolean => !inPlugin && typeof navigator !== "undefined" && typeof navigator.requestMIDIAccess === "function";

interface Channel {
  wheel: number;
  pressure: number;
  slide: number;
  damper: boolean;
  rpnMSB: number;
  rpnLSB: number;
  range?: number;
}

interface Port {
  input: MIDIInput;
  channels: Channel[];
  lowerScope: MidiZone;
  upperScope: MidiZone;
  lower: number;
  upper: number;
  reported: boolean;
}

interface NoteControls {
  bend: number;
  /** The controller's original 7-bit scale, before combining with the manager. */
  pressure: number;
  slide: number;
}

interface Owner {
  port: Port;
  channel: number;
  slideOrigin: number;
  /** The optional independent voice follows a single physical strike. */
  harmonyContact?: number;
  /** Note-level expression captured at physical release while the pedal is down. */
  sustained?: NoteControls;
}

let handlers: MidiHandlers | null = null;
let access: MIDIAccess | null = null;
let pending: Promise<void> | null = null;
/** bumped by disconnect: a connection still waiting for permission then gives up */
let generation = 0;
const ports = new Map<string, Port>();
const owners = new Map<number, Owner[]>();
let harmonyOwner: { note: number; owner: Owner } | undefined;
let harmonySerial = 0;
const fallbacks = new Map<string, MidiMpeFallback>();
let fallbacksEnabled = true; // Play and Sing use MPE expression.

const channelState = (): Channel => ({ wheel: 8192, pressure: 0, slide: 64, damper: false, rpnMSB: 127, rpnLSB: 127 });

function manager({ lower, upper }: Port, channel: number): number | undefined {
  if (channel > 0 && channel <= lower) return 0;
  if (channel < 15 && channel >= 15 - upper) return 15;
  return undefined;
}

function isManager(port: Port, channel: number): boolean {
  return (channel === 0 && port.lower > 0) || (channel === 15 && port.upper > 0);
}

function zoneOf(port: Port, channel: number): MidiZone | undefined {
  const managerChannel = manager(port, channel) ?? (isManager(port, channel) ? channel : undefined);
  if (managerChannel !== undefined) return managerChannel === 0 ? port.lowerScope : port.upperScope;
}

/** The same channel may switch between ordinary, member, and manager. */
function role(port: Port, channel: number): number {
  return manager(port, channel) ?? (isManager(port, channel) ? channel + 16 : -1);
}

function range(port: Port, channel: number): number {
  return port.channels[channel].range ?? (manager(port, channel) === undefined ? 2 : 48);
}

function channelBend(port: Port, channel: number): number {
  return ((port.channels[channel].wheel - 8192) / 8192) * range(port, channel);
}

function noteControls({ port, channel, slideOrigin }: Owner): NoteControls {
  const state = port.channels[channel];
  return {
    bend: channelBend(port, channel),
    pressure: state.pressure,
    slide: state.slide - slideOrigin,
  };
}

function expressionOf(owner: Owner): NoteExpression {
  const { port, channel } = owner;
  const managerChannel = manager(port, channel);
  const note = (managerChannel !== undefined ? owner.sustained : undefined) ?? noteControls(owner);
  const global = managerChannel === undefined ? undefined : port.channels[managerChannel];
  const fingerSlide = global === undefined ? 0 : note.slide;
  const zoneSlide = (global ?? (isManager(port, channel) ? port.channels[channel] : undefined))?.slide ?? 64;
  return {
    bend: note.bend + (managerChannel === undefined ? 0 : channelBend(port, managerChannel)),
    pressure: Math.min(127, note.pressure + (global?.pressure ?? 0)) / 127,
    slide: Math.max(-1, Math.min(1, (fingerSlide + zoneSlide - 64) / 127)),
  };
}

function primary(contacts: Owner[]): Owner | undefined {
  return contacts.find((owner) => owner.harmonyContact === undefined && owner.sustained === undefined)
    ?? contacts.find((owner) => owner.harmonyContact === undefined);
}

function followsExpression(owner: Owner, port: Port, channel?: number): boolean {
  if (owner.port !== port) return false;
  const zone = manager(port, owner.channel);
  const noteControl = owner.channel === channel && !(owner.sustained && zone !== undefined);
  return channel === undefined || noteControl || zone === channel;
}

function updateExpression(port: Port, channel?: number): void {
  for (const [note, contacts] of owners) {
    const owner = primary(contacts);
    if (owner && followsExpression(owner, port, channel)) {
      handlers?.expression?.(note, expressionOf(owner));
    }
  }
  const extra = harmonyOwner?.owner;
  if (extra?.harmonyContact !== undefined && followsExpression(extra, port, channel)) {
    handlers?.harmony?.({ type: "expression", contact: extra.harmonyContact, expression: expressionOf(extra) });
  }
}

function hasHarmonyLead(port: Port, channel: number, lead: "play" | number): boolean {
  if (manager(port, channel) === undefined) return false;
  for (const [note, contacts] of owners) {
    if (lead !== "play" && lead !== note) continue;
    if (contacts.some((owner) => owner.harmonyContact === undefined && manager(owner.port, owner.channel) !== undefined
      && (owner.port !== port || owner.channel !== channel || owner.sustained !== undefined)
      && (lead === "play" || owner === primary(contacts) && owner.sustained === undefined))) return true;
  }
  return false;
}

function press(port: Port, channel: number, note: number, velocity: number, time: number): void {
  let contacts = owners.get(note);
  if (!contacts) owners.set(note, (contacts = []));
  const previous = primary(contacts);
  const index = contacts.findIndex((entry) => entry.port === port && entry.channel === channel);
  const replaced = contacts[index];
  const reStrike = replaced !== undefined && replaced === previous
    && contacts.every((owner) => owner === replaced || owner.harmonyContact !== undefined);
  if (index >= 0) {
    if (!replaced.sustained) return;
    contacts.splice(index, 1);
  }
  const owner: Owner = { port, channel, slideOrigin: port.channels[channel].slide };
  const priorHarmony = replaced?.harmonyContact;
  const lead = handlers?.harmonyPolicy?.(time);
  const starting = !replaced && !harmonyOwner;
  if (lead !== undefined && (starting || priorHarmony !== undefined)
    && (priorHarmony !== undefined && lead === "play" || hasHarmonyLead(port, channel, lead))) {
    owner.harmonyContact = ++harmonySerial;
    contacts.push(owner);
    harmonyOwner = { note, owner };
    handlers?.harmony?.({ type: "strike", contact: owner.harmonyContact, note, velocity, expression: expressionOf(owner) });
    return;
  }
  if (priorHarmony !== undefined) {
    harmonyOwner = undefined;
    handlers?.harmony?.({ type: "release", contact: priorHarmony });
  }
  contacts.push(owner);
  if (!previous || reStrike) handlers?.noteOn(note, velocity, expressionOf(owner), time);
  else if (primary(contacts) === owner) handlers?.expression?.(note, expressionOf(owner));
}

/** Keep one musical note even as the controlling physical contact changes. */
function retainWhere(keep: (owner: Owner) => boolean, onlyNote?: number, reason?: "release" | "harmony-stop" | MidiZone): void {
  const panicZone = typeof reason === "symbol" ? reason : undefined;
  const cut = panicZone && handlers?.zoneSoundOff;
  const immediate = (panicZone !== undefined || reason === "harmony-stop") ? true : undefined;
  const stopped: number[] | undefined = cut ? [] : undefined;
  for (const [note, old] of owners) {
    if (onlyNote !== undefined && note !== onlyNote) continue;
    const previous = primary(old);
    const kept = old.filter(keep);
    const next = primary(kept);
    if (kept.length === 0) owners.delete(note);
    else if (kept.length !== old.length) owners.set(note, kept);
    if (previous && !next) {
      if (stopped) stopped.push(note);
      else handlers?.noteOff(note, reason === "release" ? zoneOf(previous.port, previous.channel) : undefined);
    } else if (next && next !== previous) handlers?.expression?.(note, expressionOf(next));
    const extra = harmonyOwner;
    if (extra?.note === note && extra.owner.harmonyContact !== undefined && !kept.includes(extra.owner)) {
      harmonyOwner = undefined;
      handlers?.harmony?.({ type: "release", contact: extra.owner.harmonyContact, immediate });
    }
  }
  if (cut && stopped && panicZone) cut(stopped, panicZone);
}

/** Remove matching contacts. A zone panic sends a single batched cutoff to the voice. */
function retireWhere(match: (owner: Owner) => boolean, reason?: "release" | MidiZone): void {
  retainWhere((owner) => !match(owner), undefined, reason);
}

function damperDown({ port, channel }: Owner): boolean {
  if (!handlers?.damperEnabled?.()) return false;
  return port.channels[manager(port, channel) ?? channel].damper;
}

function release(port: Port, channel: number, onlyNote?: number): void {
  // Manager All Notes Off releases the zone. A key-up always addresses its own channel.
  const wholeZone = onlyNote === undefined && isManager(port, channel);
  retainWhere((owner) => {
    if (owner.port !== port || owner.sustained) return true;
    if (owner.channel !== channel && !(wholeZone && manager(port, owner.channel) === channel)) return true;
    if (!damperDown(owner)) return false;
    owner.sustained = noteControls(owner);
    return true;
  }, onlyNote, "release");
}

function releaseDamper(port: Port): void {
  retireWhere((owner) => owner.port === port && owner.sustained !== undefined && !damperDown(owner), "release");
}

function applyZones(port: Port, lower: number, upper: number, resetManager?: number): void {
  const previous = port.channels.map((_, i) => role(port, i));
  port.lower = lower;
  port.upper = upper;
  const changed = new Set<number>();
  for (const [i, old] of previous.entries()) {
    if (role(port, i) !== old) {
      port.channels[i] = channelState();
      changed.add(i);
    }
    // A repeated configuration also restores the named zone's bend ranges.
    if (resetManager !== undefined && (i === resetManager || manager(port, i) === resetManager)) {
      port.channels[i].range = undefined;
    }
  }
  if (changed.size) retireWhere((owner) => owner.port === port && changed.has(owner.channel));
  updateExpression(port);
}

function publishInputs(): void {
  handlers?.inputs(Array.from(ports.values(), ({ input, reported, lower, upper }) => ({
    id: input.id,
    name: input.name || "MIDI keyboard",
    fallback: fallbacks.get(input.id) ?? "auto",
    deviceZone: reported ? { lower, upper } : undefined,
  })));
}

function setZone(port: Port, channel: number, count: number): void {
  if ((channel !== 0 && channel !== 15) || count > 15) return;
  // The first real announcement replaces the fallback atomically. Later messages can add a second zone.
  const available = Math.max(0, 14 - count);
  const other = port.reported ? (channel === 0 ? port.upper : port.lower) : 0;
  const otherCount = count > 0 ? Math.min(other, available) : other;
  const lower = channel === 0 ? count : otherCount;
  const upper = channel === 15 ? count : otherCount;
  const changed = !port.reported || lower !== port.lower || upper !== port.upper;
  port.reported = true;
  applyZones(port, lower, upper, channel);
  if (changed) publishInputs();
}

function applyFallback(port: Port): void {
  if (port.reported) return;
  const fallback = fallbacksEnabled ? fallbacks.get(port.input.id) : undefined;
  applyZones(port, fallback === "lower" ? 15 : 0, fallback === "upper" ? 15 : 0);
}

export function setMidiMpeFallback(id: string, fallback: MidiMpeFallback): void {
  const port = ports.get(id);
  if (!port || port.reported || (fallbacks.get(id) ?? "auto") === fallback) return;
  if (fallback === "auto") fallbacks.delete(id);
  else fallbacks.set(id, fallback);
  applyFallback(port);
  publishInputs();
}

/** Browser fallback zones are available only in modes that use Web MIDI expression. */
export function setMidiMpeFallbacksEnabled(enabled: boolean): void {
  if (fallbacksEnabled === enabled) return;
  fallbacksEnabled = enabled;
  for (const port of ports.values()) {
    if (fallbacks.has(port.input.id)) applyFallback(port);
  }
}

function control(port: Port, channel: number, number: number, value: number): void {
  const state = port.channels[channel];
  if (number === 120) {
    if (manager(port, channel) !== undefined) return; // Keep the web instrument's manager panic convention.
    const zone = isManager(port, channel);
    retireWhere((owner) => owner.port === port && (owner.channel === channel || (zone && manager(port, owner.channel) === channel)), zoneOf(port, channel));
  } else if (number === 123) {
    release(port, channel);
  } else if (number === 64) {
    if (manager(port, channel) !== undefined) return; // Damper is a zone-level message in MPE.
    state.damper = value >= 64;
    if (!state.damper) releaseDamper(port);
  } else if (number === 121) {
    const zone = isManager(port, channel);
    const inScope = (candidate: number) => candidate === channel || (zone && manager(port, candidate) === channel);
    for (const [i, current] of port.channels.entries()) {
      if (inScope(i)) port.channels[i] = { ...channelState(), range: current.range };
    }
    for (const ownersOfPitch of owners.values()) {
      for (const owner of ownersOfPitch) {
        if (owner.port === port && inScope(owner.channel)) owner.slideOrigin = port.channels[owner.channel].slide;
      }
    }
    // Let a pedal-held voice receive the reset before its coda starts.
    updateExpression(port, channel);
    releaseDamper(port);
  } else if (number === 74 && role(port, channel) !== -1) {
    state.slide = value;
    updateExpression(port, channel);
  } else if (number === 101) state.rpnMSB = value;
  else if (number === 100) state.rpnLSB = value;
  else if (number === 99 || number === 98) {
    // Data Entry after an NRPN must not write the previously selected RPN.
    state.rpnMSB = state.rpnLSB = 127;
  } else if ((number === 6 || number === 38) && state.rpnMSB === 0 && state.rpnLSB === 0) {
    const received = number === 6 ? value : Math.floor(range(port, channel)) + Math.min(value, 99) / 100;
    const sensitivity = Math.min(received, 96);
    const zone = manager(port, channel);
    if (zone === undefined) {
      state.range = sensitivity;
      updateExpression(port, channel);
    } else {
      // A member range applies to every member, independent of the manager's range.
      for (const [member, next] of port.channels.entries()) {
        if (manager(port, member) === zone) next.range = sensitivity;
      }
      updateExpression(port, zone);
    }
  } else if (number === 6 && state.rpnMSB === 0 && state.rpnLSB === 6) {
    setZone(port, channel, value);
  }
}

function receive(port: Port, message: MIDIMessageEvent): void {
  if (ports.get(port.input.id) !== port) return; // a late event from a retired input
  const d = message.data;
  if (!d || d.length < 2 || d[1] >= 128) return;
  const kind = d[0] & 0xf0;
  const channel = d[0] & 0x0f;
  if (kind === 0xd0) {
    if (d.length !== 2) return;
    port.channels[channel].pressure = d[1];
    updateExpression(port, channel);
    return;
  }
  if (d.length !== 3 || d[2] >= 128) return;
  if (kind === 0x90 && d[2] > 0) {
    const time = Number.isFinite(message.timeStamp) ? message.timeStamp : performance.now();
    press(port, channel, d[1], d[2], time);
  }
  else if (kind === 0x80 || kind === 0x90) release(port, channel, d[1]);
  else if (kind === 0xb0) control(port, channel, d[1], d[2]);
  else if (kind === 0xe0) {
    port.channels[channel].wheel = d[1] | (d[2] << 7);
    updateExpression(port, channel);
  }
}

function attach(a: MIDIAccess): void {
  const retired = new Set<Port>();
  for (const [id, port] of ports) {
    const input = a.inputs.get(id);
    if (input === port.input && input.state !== "disconnected") continue;
    port.input.onmidimessage = null;
    ports.delete(id);
    retired.add(port);
  }
  if (retired.size) retireWhere((owner) => retired.has(owner.port));
  a.inputs.forEach((input) => {
    if (input.state === "disconnected") return;
    if (ports.has(input.id)) return;
    const port: Port = {
      input, lower: 0, upper: 0, reported: false, channels: Array.from({ length: 16 }, channelState),
      lowerScope: Symbol("lower MIDI zone"), upperScope: Symbol("upper MIDI zone"),
    };
    ports.set(input.id, port);
    applyFallback(port);
    input.onmidimessage = (message) => receive(port, message);
  });
  publishInputs();
}

/** Ask for MIDI access and listen (one request at a time; resolves when connected). */
export function connectMidi(h: MidiHandlers): Promise<void> {
  handlers = h;
  if (access) return Promise.resolve();
  if (pending) return pending;
  const gen = generation;
  const p = navigator.requestMIDIAccess({ sysex: false }).then((a) => {
    if (gen !== generation) return; // disconnected while the browser was asking
    access = a;
    a.onstatechange = () => attach(a);
    attach(a);
  }, (error) => {
    if (gen === generation) throw error;
  });
  pending = p;
  const clear = () => {
    if (pending === p) pending = null;
  };
  p.then(clear, clear);
  return p;
}

export function disconnectMidi(): void {
  generation++;
  pending = null;
  if (access) access.onstatechange = null;
  access = null;
  for (const port of ports.values()) port.input.onmidimessage = null;
  ports.clear();
  retireWhere(() => true);
  handlers = null;
}

/** The caller has ended the current voice. A later release belongs to that old voice. */
export function discardMidiNotes(): void {
  retireMidiHarmony();
  owners.clear();
}

/** End the extra voice on a mode, body or audio engine change. */
export function retireMidiHarmony(): void {
  const extra = harmonyOwner;
  if (extra) retainWhere((owner) => owner !== extra.owner, extra.note, "harmony-stop");
}
