import { useRef } from "react";
import { useStore } from "../store.ts";
import { bodyLabel, PRESETS, sameBody, type BodyMix } from "../body.ts";

const STEP = 0.05;
const q = (x: number) => Math.min(1, Math.max(0, Math.round(x / STEP) * STEP));

/** Horizontal motion adjusts the adult balance. Downward motion adds Child. */
export function BodyPad() {
  const body = useStore((s) => s.body);
  const previewBody = useStore((s) => s.previewBody);
  const setBody = useStore((s) => s.setBody);
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; at: BodyMix } | null>(null);

  const at = (e: React.PointerEvent): BodyMix => {
    const previous = drag.current?.at ?? useStore.getState().body;
    const bounds = surface.current?.getBoundingClientRect();
    if (!bounds || bounds.width === 0 || bounds.height === 0) return previous;
    const child = q((e.clientY - bounds.top) / bounds.height);
    const female = child === 1 ? previous.female : q((e.clientX - bounds.left) / bounds.width);
    return { female, child };
  };
  const move = (b: BodyMix) => {
    if (!drag.current || sameBody(b, drag.current.at)) return;
    drag.current.at = b;
    previewBody(b);
  };
  const end = () => {
    const d = drag.current;
    drag.current = null;
    if (d) setBody(d.at);
  };

  return (
    <div className="body-pad-layout">
      <div className="body-pad-horizontal" aria-hidden="true">
        <span>Male</span><span>Adult blend</span><span>Female</span>
      </div>
      <div
        className="body-pad"
        role="slider"
        tabIndex={0}
        aria-label="Body between male, female and child"
        aria-valuetext={bodyLabel(body)}
        aria-valuenow={Math.round(body.child * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        title="Move left or right to blend Male and Female, and down to add Child. Arrow keys adjust the blend."
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, at: useStore.getState().body };
          move(at(e));
        }}
        onPointerMove={(e) => drag.current?.id === e.pointerId && move(at(e))}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onKeyDown={(e) => {
          const b = useStore.getState().body;
          const next =
            e.key === "ArrowLeft" ? { ...b, female: q(b.female - STEP) }
            : e.key === "ArrowRight" ? { ...b, female: q(b.female + STEP) }
            : e.key === "ArrowUp" ? { ...b, child: q(b.child - STEP) }
            : e.key === "ArrowDown" ? { ...b, child: q(b.child + STEP) }
            : e.key === "Home" ? PRESETS.male
            : null;
          if (!next) return;
          e.preventDefault();
          if (!sameBody(next, b)) setBody(next);
        }}
      >
        <div className="body-pad-surface" ref={surface} aria-hidden="true">
          <span className="body-dot" style={{ left: body.female * 100 + "%", top: body.child * 100 + "%" }} />
        </div>
      </div>
      <div className="body-pad-vertical" aria-hidden="true">
        <span>Adult</span><span>↓</span><span>Child</span>
      </div>
    </div>
  );
}
