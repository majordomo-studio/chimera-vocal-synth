import type { ComponentProps, ReactNode } from "react";
import { useStore } from "../store.ts";
import { Encoder, EncoderPages } from "./Encoder.tsx";

export function PerformanceEncoderPages(props: Omit<ComponentProps<typeof EncoderPages>, "leading">) {
  const volume = useStore((s) => s.volume);
  const setVolume = useStore((s) => s.setVolume);
  return (
    <EncoderPages
      {...props}
      leading={
        <Encoder label="Volume" value={volume} min={0} max={1} step={0.01}
          onChange={(v) => setVolume(Math.round(v * 100) / 100)}
          format={(v) => ({ value: String(Math.round(v * 100)), unit: "%" })} slot={0} />
      }
    />
  );
}

export function PerformanceControlPanel({ mode, children }: { mode: "play" | "speak" | "sing" | "beatbox"; children: ReactNode }) {
  return (
    <section className={`voice-controls voice-controls-${mode}`} aria-label="Voice controls">
      <div className="voice-controls-face">
        <div className="voice-controls-inputs">
          {children}
        </div>
      </div>
    </section>
  );
}
