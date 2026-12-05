import type { ReactNode } from "react";

export function PerformanceControlPanel({ mode, children }: { mode: "play" | "speak" | "sing" | "beatbox"; children: ReactNode }) {
  return (
    <section className={`voice-controls voice-controls-${mode}`} aria-label="Voice controls">
      <div className="voice-controls-face">
        <div className="voice-controls-marks" aria-hidden="true">
          <i /><i /><i /><i />
        </div>
        <div className="voice-controls-inputs">
          {mode === "sing" && <h2>Voice</h2>}
          {mode === "beatbox" && <h2>Tempo</h2>}
          {children}
        </div>
      </div>
      <div className="voice-controls-grille" aria-hidden="true" />
    </section>
  );
}
