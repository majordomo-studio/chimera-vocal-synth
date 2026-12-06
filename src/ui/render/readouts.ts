/**
 * The face screen's readouts: formants and info lines in one corner, and four OP-1 style slots
 * (big numerals in each control's colour). Shared by the 2D and 3D anatomy views.
 */
import { TEXT, V } from "../colors.ts";
import { ipaGlyph, label, labelWidth, LABEL_MIN } from "./vector.ts";

/** an OP-1 style articulator readout */
export interface Slot {
  label: string;
  value: string;
  unit?: string;
  color: string;
  /** value is an IPA symbol, drawn as strokes */
  ipa?: boolean;
}

export interface TractReadoutLayout {
  compact: boolean;
  largeType: boolean;
}

/** Both views use the same tract column and responsive type size. */
export function tractReadoutLayout(canvas: HTMLElement): TractReadoutLayout {
  const tract = canvas.closest(".human-tract");
  const compact = (tract?.clientWidth ?? canvas.clientWidth) < 560;
  const wide = tract && getComputedStyle(tract).getPropertyValue("--wide-tract-readouts").trim() === "1";
  return { compact, largeType: !compact || !!wide };
}

/** Width of the drawing area, excluding the readouts at the right. */
export function tractDrawingWidth(width: number, compact: boolean): number {
  return width - Math.min(width * 0.55, compact ? 182 : 222);
}

export function drawReadouts(ctx: CanvasRenderingContext2D, w: number, h: number, layout: TractReadoutLayout, formants: number[], info: string[], slots: Slot[]): void {
  const { compact, largeType } = layout;
  const inset = compact ? 8 : 12;
  const left = tractDrawingWidth(w, compact) + inset;
  const right = w - inset;
  const big = largeType ? 30 : 19;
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
  const cellHeight = largeType ? 56 : 40;
  slots.slice(0, 4).forEach((slot, index) => {
    const x = left + index % 2 * cellWidth;
    const rowY = h - inset - (2 - Math.floor(index / 2)) * cellHeight;
    const baseline = rowY + 16 + big;
    const cellRight = x + cellWidth - 8;
    const unit = slot.unit?.toUpperCase();
    const unitOptions = { size: LABEL_MIN, color: slot.color, align: "right" as const };
    const valueRight = unit ? cellRight - labelWidth(ctx, unit, unitOptions) - 3 : cellRight;
    const labelRight = slot.label === "Jaw" || slot.label === "Lips" ? cellRight : valueRight;
    label(ctx, slot.label.toUpperCase(), labelRight, rowY + 8, unitOptions);
    const valueSize = big * 0.85 * (slot.value.length > 4 ? 0.76 : 1);
    if (slot.ipa) {
      const glyphSize = valueSize * 1.4;
      const glyphWidth = labelWidth(ctx, slot.value, { size: glyphSize });
      ipaGlyph(ctx, valueRight - glyphWidth / 2, baseline, slot.value, glyphSize, slot.color);
    } else {
      label(ctx, slot.value.toUpperCase(), valueRight, baseline,
            { size: valueSize, color: slot.color, weight: "m", align: "right" });
    }
    if (unit) label(ctx, unit, cellRight, baseline, unitOptions);
  });
}
