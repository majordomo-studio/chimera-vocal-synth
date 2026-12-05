import { Screen } from "./Screen.tsx";
import { Stroboscope } from "./Stroboscope.tsx";
import { TubeView } from "./TubeView.tsx";

export function VocalScopes() {
  return (
    <div className="vocal-scopes watch" role="group" aria-label="Tube and vocal folds">
      <Screen watch className="s-tube" title="Tube" sub="Glottis to lips">
        <TubeView />
      </Screen>
      <Screen watch className="s-folds" title="Vocal folds" sub="Slowed 100×">
        <Stroboscope />
      </Screen>
    </div>
  );
}
