/**
 * The face screen's readouts: formants and info lines in one corner, and four OP-1 style slots
 * (big numerals in each control's colour). Shared by the 2D and 3D anatomy views.
 */
import { TEXT, V } from "../colors.ts";
import { dot, ipaGlyph, label, labelWidth, LABEL_MIN } from "./vector.ts";

/** an OP-1 style articulator readout */
export interface Slot {
  label: string;
  value: string;
  unit?: string;
  color: string;
  /** value is an IPA symbol, drawn as strokes */
  ipa?: boolean;
}

/** Choose typography from the column width, independent of the display height. */
export function compactTractReadouts(canvas: HTMLElement): boolean {
  return (canvas.closest(".human-tract")?.clientWidth ?? canvas.clientWidth) < 560;
}

/** Width of the drawing area, excluding the readouts at the right. */
export function tractDrawingWidth(width: number, compact: boolean): number {
  return width - Math.min(width * 0.55, compact ? 182 : 222);
}

export function drawReadouts(ctx: CanvasRenderingContext2D, w: number, h: number, compact: boolean, formants: number[], info: string[], slots: Slot[]): void {
  const inset = compact ? 8 : 12;
  const left = tractDrawingWidth(w, compact) + inset;
  const right = w - inset;
  const big = compact ? 19 : 30;
  let y = 19;
  formants.slice(0, 3).forEach((formant, index) => {
    const value = `${Math.round(formant)} HZ`;
    const options = { size: compact ? 13 : 15, color: V.amber, align: "right" as const };
    label(ctx, value, right, y, options);
    label(ctx, `F${index + 1}`, right - labelWidth(ctx, value, options) - 8, y,
          { size: LABEL_MIN, color: TEXT.secondary, align: "right" });
    y += 14;
  });

  if (formants.length && info.length) y += 6;
  const compactInfo = (compact || h < 255) && right - left >= 145;
  info.forEach((line, index) => {
    const columnRight = compactInfo && index % 2 === 0 ? (left + right) / 2 - 4 : right;
    const row = compactInfo ? Math.floor(index / 2) : index;
    label(ctx, line, columnRight, y + row * 13, { size: LABEL_MIN, color: TEXT.secondary, align: "right" });
  });

  const cellWidth = (right - left + 8) / 2;
  const cellHeight = compact ? 40 : 56;
  slots.slice(0, 4).forEach((slot, index) => {
    const x = left + index % 2 * cellWidth;
    const rowY = h - inset - (2 - Math.floor(index / 2)) * cellHeight;
    dot(ctx, x + 3, rowY + 4, 3, slot.color);
    label(ctx, slot.label.toUpperCase(), x + 10, rowY + 8, { size: LABEL_MIN, color: slot.color });
    const baseline = rowY + 16 + big;
    const value = slot.value.toUpperCase();
    const options = { size: slot.value.length > 4 ? big * 0.76 : big, color: slot.color, weight: "m" as const };
    if (slot.ipa) ipaGlyph(ctx, x + big * 0.47, baseline, slot.value, big * 1.4, slot.color);
    else label(ctx, value, x, baseline, options);
    if (slot.unit) label(ctx, slot.unit.toUpperCase(), x + labelWidth(ctx, value, options) + 3, baseline,
                         { size: LABEL_MIN, color: slot.color });
  });
}
