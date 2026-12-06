import type { ReactNode } from "react";
import { Screen } from "./Screen.tsx";
import { SpectrumView } from "./SpectrumView.tsx";
import { Stroboscope } from "./Stroboscope.tsx";
import { TubeView } from "./TubeView.tsx";

export function VocalScopes({ showsSpectrum = false, controls }: { showsSpectrum?: boolean; controls?: ReactNode }) {
  return (
    <div className={controls ? "vocal-scopes" : "vocal-scopes watch"} role="group" aria-label={showsSpectrum ? "Play voice controls and charts" : "Tube and vocal folds"}>
      {controls}
      <Screen watch className="s-tube" title="Tube" sub="Glottis to lips">
        <TubeView />
      </Screen>
      <Screen watch className="s-folds" title="Vocal folds" sub="Slowed 100×">
        <Stroboscope />
      </Screen>
      {showsSpectrum && (
        <Screen watch className="s-spec" title="Spectrum">
          <SpectrumView />
        </Screen>
      )}
    </div>
  );
}
