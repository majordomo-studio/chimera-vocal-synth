/**
 * Web MIDI keyboards: the voice hears one note per pitch across connected inputs. A physical
 * owner takes precedence over a pedal-held owner without a second strike or lyric advance.
 */
import { inPlugin } from "../audio/pluginBridge.ts";
import type { NoteExpression } from "../wasm/types.ts";

export type MidiStatus = "off" | "connecting" | "on" | "unsupported" | "denied";

export interface MidiHandlers {
  noteOn: (note: number, velocity: number, expression: NoteExpression) => void;
  noteOff: (note: number) => void;
  expression?: (note: number, values: NoteExpression) => void;
  damperEnabled?: () => boolean;
  /** names of the connected inputs (on every change) */
  inputs: (names: string[]) => void;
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
  lower: number;
  upper: number;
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

const channelState = (): Channel => ({ wheel: 8192, pressure: 0, slide: 64, damper: false, rpnMSB: 127, rpnLSB: 127 });

function manager({ lower, upper }: Port, channel: number): number | undefined {
  if (channel > 0 && channel <= lower) return 0;
  if (channel < 15 && channel >= 15 - upper) return 15;
  return undefined;
}

function isManager(port: Port, channel: number): boolean {
  return (channel === 0 && port.lower > 0) || (channel === 15 && port.upper > 0);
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
  return contacts.find((owner) => owner.sustained === undefined) ?? contacts[0];
}

function updateExpression(port: Port, channel?: number): void {
  for (const [note, contacts] of owners) {
    const owner = primary(contacts);
    if (!owner || owner.port !== port) continue;
    const zone = manager(port, owner.channel);
    const noteControl = owner.channel === channel && !(owner.sustained && zone !== undefined);
    if (channel === undefined || noteControl || zone === channel) {
      handlers?.expression?.(note, expressionOf(owner));
    }
  }
}

function press(port: Port, channel: number, note: number, velocity: number): void {
  let contacts = owners.get(note);
  if (!contacts) owners.set(note, (contacts = []));
  const previous = primary(contacts);
  const index = contacts.findIndex((entry) => entry.port === port && entry.channel === channel);
  const reStrike = index >= 0 && contacts.length === 1;
  if (index >= 0) {
    if (!contacts[index].sustained) return;
    contacts.splice(index, 1);
  }
  const owner = { port, channel, slideOrigin: port.channels[channel].slide };
  contacts.push(owner);
  if (!previous || reStrike) handlers?.noteOn(note, velocity, expressionOf(owner));
  else if (primary(contacts) === owner) handlers?.expression?.(note, expressionOf(owner));
}

/** Keep one musical note even as the controlling physical contact changes. */
function retainWhere(keep: (owner: Owner) => boolean, onlyNote?: number): void {
  for (const [note, old] of owners) {
    if (onlyNote !== undefined && note !== onlyNote) continue;
    const previous = primary(old);
    const kept = old.filter(keep);
    const next = primary(kept);
    if (!next) {
      owners.delete(note);
      handlers?.noteOff(note);
    } else {
      if (kept.length !== old.length) owners.set(note, kept);
      if (next !== previous) handlers?.expression?.(note, expressionOf(next));
    }
  }
}

/** Force interruption on panic, device removal or a channel changing its role. */
function retireWhere(match: (owner: Owner) => boolean): void {
  retainWhere((owner) => !match(owner));
}

function damperDown({ port, channel }: Owner): boolean {
  if (!handlers?.damperEnabled?.()) return false;
  return port.channels[manager(port, channel) ?? channel].damper;
}

function release(port: Port, channel: number, onlyNote?: number): void {
  retainWhere((owner) => {
    if (owner.port !== port || owner.channel !== channel || owner.sustained) return true;
    if (!damperDown(owner)) return false;
    owner.sustained = noteControls(owner);
    return true;
  }, onlyNote);
}

function releaseDamper(port: Port): void {
  retireWhere((owner) => owner.port === port && owner.sustained !== undefined && !damperDown(owner));
}

function setZone(port: Port, channel: number, count: number): void {
  if ((channel !== 0 && channel !== 15) || count > 15) return;
  const previous = port.channels.map((_, i) => role(port, i));
  const side = channel === 0 ? "lower" : "upper";
  const other = channel === 0 ? "upper" : "lower";
  port[side] = count;
  if (count > 0) port[other] = Math.min(port[other], Math.max(0, 14 - count));
  const changed = new Set<number>();
  for (const [i, old] of previous.entries()) {
    if (role(port, i) !== old) {
      port.channels[i] = channelState();
      changed.add(i);
    }
    // A repeated configuration also restores the named zone's bend ranges.
    if (i === channel || manager(port, i) === channel) port.channels[i].range = undefined;
  }
  if (changed.size) retireWhere((owner) => owner.port === port && changed.has(owner.channel));
  updateExpression(port);
}

function control(port: Port, channel: number, number: number, value: number): void {
  const state = port.channels[channel];
  if (number === 120) {
    const zone = isManager(port, channel);
    retireWhere((owner) => owner.port === port && (owner.channel === channel || (zone && manager(port, owner.channel) === channel)));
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
    releaseDamper(port);
    updateExpression(port, channel);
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
  if (kind === 0x90 && d[2] > 0) press(port, channel, d[1], d[2]);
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
  const names: string[] = [];
  a.inputs.forEach((input) => {
    if (input.state === "disconnected") return;
    names.push(input.name || "MIDI keyboard");
    if (ports.has(input.id)) return;
    const port: Port = { input, lower: 0, upper: 0, channels: Array.from({ length: 16 }, channelState) };
    ports.set(input.id, port);
    input.onmidimessage = (message) => receive(port, message);
  });
  handlers?.inputs(names);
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
  owners.clear();
}
