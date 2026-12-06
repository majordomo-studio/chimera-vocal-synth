import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "./store.ts";
import { engine } from "../audio/AudioEngine.ts";
import { inPlugin } from "../audio/pluginBridge.ts";
import { AnatomyView } from "./components/AnatomyView.tsx";
import { VocalScopes } from "./components/VocalScopes.tsx";
import { VowelMap } from "./components/VowelMap.tsx";
import { VoiceControls } from "./components/VoiceControls.tsx";
import { PerformanceControlPanel, PerformanceEncoderPages } from "./components/PerformanceControlPanel.tsx";
import { PerformanceKeys } from "./components/Keys.tsx";
import { ActionBar, PrimaryButton } from "./components/ActionBar.tsx";
import { Segmented, Toggle } from "./components/Controls.tsx";
import { Chip, Screen } from "./components/Screen.tsx";
import { SpeakRight, speechInfo, speechSlots, speechWords } from "./components/SpeakPanel.tsx";
import { BestiaryRight } from "./components/BestiaryPanel.tsx";
import { CreatureView } from "./components/CreatureView.tsx";
import { BeatboxRight, BeatboxTempoControls, BeatOverlay, beatInfo, beatSlots } from "./components/BeatboxPanel.tsx";
import { SingRight, SongControls, singInfo, singWords } from "./components/SingPanel.tsx";
import type { Mode } from "./store.ts";
import type { BodyName } from "../worklet/protocol.ts";
import { BodyPad } from "./components/BodyPad.tsx";
import { ResizeGrip } from "./components/ResizeGrip.tsx";
import { presetOf, PRESETS } from "./body.ts";

// three.js only loads when the 3D view is first shown
const AnatomyView3D = lazy(() => import("./components/AnatomyView3D.tsx").then((m) => ({ default: m.AnatomyView3D })));
// the duet page (`?show=<id>`): two 3D heads replaying a pre-rendered song
const DuetPage = lazy(() => import("./components/DuetPage.tsx").then((m) => ({ default: m.DuetPage })));

/** the show to play, from `?show=<id>` (a plain folder name under public/shows) */
function showId(): string | null {
  const id = new URLSearchParams(window.location.search).get("show");
  return id && /^[\w-]+$/.test(id) ? id : null;
}

function TopBar() {
  const started = useStore((s) => s.started);
  const volume = useStore((s) => s.volume);
  const setVolume = useStore((s) => s.setVolume);
  const mode = useStore((s) => s.mode);
  const setMode = useStore((s) => s.setMode);
  const light = useStore((s) => s.lightAudio);
  const [load, setLoad] = useState(0);
  const [stopped, setStopped] = useState<string | null>(null);
  useEffect(() => {
    const id = setInterval(() => {
      setLoad(engine.load);
      if (inPlugin) setStopped(engine.error);
    }, 500);
    return () => clearInterval(id);
  }, []);
  return (
    <header className="topbar">
      <div className="brand">
        <span className="wordmark">Chimera</span>
        <span className="tagline">A voice grown from a simulated airway</span>
      </div>
      <Segmented<Mode>
        label="Mode"
        value={mode}
        onChange={setMode}
        options={
          inPlugin
            ? [
                { value: "sing", label: "Sing" },
                { value: "play", label: "Play" },
                { value: "speak", label: "Speak" },
                { value: "beatbox", label: "Beatbox" },
              ]
            : [
                { value: "sing", label: "Sing" },
                { value: "play", label: "Play" },
                { value: "speak", label: "Speak" },
                { value: "beatbox", label: "Beatbox" },
                { value: "bestiary", label: "Bestiary" },
              ]
        }
      />
      <div className="topbar-right">
        {mode === "bestiary" && (
          <label className="volume">
            <span>Volume</span>
            <input type="range" min={0} max={1} step={0.01} value={volume} onChange={(e) => setVolume(Number(e.target.value))} style={{ "--pos": `${volume * 100}%` } as React.CSSProperties} />
          </label>
        )}
        {stopped ? (
          <span className="load error">{stopped}</span>
        ) : started ? (
          <span className="load" title={"Share of the audio thread's time budget used by the simulation" + (light ? ". This device couldn't keep up at 48 kHz, so the voice runs at 32 kHz: lighter, a little duller. Reload to try 48 kHz again." : "")}>
            Engine load {Math.round(load * 100)} %{light && " · 32 kHz"}
          </span>
        ) : null}
        {!inPlugin && (
          <a className="plugin-link" href="/plugin/" title="CHIMERA as a CLAP, VST3 and AU plugin for your DAW">
            Plugin
          </a>
        )}
        {!inPlugin && (
          <a className="repo-link" href="https://github.com/jamesondh/chimera-vocal-synth" target="_blank" rel="noreferrer" aria-label="Source code on GitHub" title="Source code on GitHub">
            <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
              <path
                fill="currentColor"
                d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
              />
            </svg>
          </a>
        )}
      </div>
    </header>
  );
}

function ViewToggles() {
  const view = useStore((s) => s.view);
  const setView = useStore((s) => s.setView);
  const bestiary = useStore((s) => s.mode === "bestiary");
  return (
    <div className="view-toggles">
      {!bestiary && <Toggle label="3D" showsIndicator={false} checked={view.threeD} onChange={(v) => setView({ threeD: v })} />}
      <Toggle label="Sound pressure" checked={view.pressure} onChange={(v) => setView({ pressure: v })} />
      {!bestiary && <Toggle label="Airflow" checked={view.particles} onChange={(v) => setView({ particles: v })} />}
      <Toggle label={bestiary ? "Labels" : "Measurements"} checked={view.calipers} onChange={(v) => setView({ calipers: v })} />
      {!bestiary && <Toggle label="Grid" showsIndicator={false} checked={view.grid} onChange={(v) => setView({ grid: v })} />}
    </div>
  );
}

/** Three body presets and a pad for adjusting adult balance and child blend. */
function BodyControl() {
  const body = useStore((s) => s.body);
  const setBody = useStore((s) => s.setBody);
  return (
    <div className="body-control">
      <div className="body-control-heading">
        <span>Body blend</span>
        <Segmented<BodyName>
          label="Body"
          value={presetOf(body)}
          onChange={(b) => setBody(PRESETS[b])}
          options={[
            { value: "male", label: "Male" },
            { value: "female", label: "Female" },
            { value: "child", label: "Child" },
          ]}
        />
      </div>
      <BodyPad />
    </div>
  );
}

/** The tall left screen: the face (or the creature) with its overlays. No title: it shows itself. */
function LeftScreen() {
  const mode = useStore((s) => s.mode);
  const threeD = useStore((s) => s.view.threeD);
  const bestiary = mode === "bestiary";
  const Face = threeD ? AnatomyView3D : AnatomyView;
  return (
    <Screen
      className={bestiary ? "left" : "left human-tract"}
      focus
      label={bestiary ? "Live creature airway" : "Live vocal tract"}
      tools={bestiary ? <ViewToggles /> : undefined}
      footer={bestiary ? undefined : (
        <div className="tract-controls">
          <BodyControl />
          <div className="screen-tools"><ViewToggles /></div>
        </div>
      )}
    >
      <Suspense fallback={null}>
        {bestiary ? <CreatureView /> : mode === "speak" ? <Face slots={speechSlots} info={speechInfo} overlay={speechWords} /> : mode === "sing" ? <Face info={singInfo} overlay={singWords} /> : mode === "beatbox" ? <Face slots={beatSlots} info={beatInfo} showFormants={false} /> : <Face />}
      </Suspense>
      {mode === "beatbox" && <BeatOverlay />}
    </Screen>
  );
}

/** Play's main button: breathe (the voice sounds while it's on), and Whisper beside it. */
function PlayActions() {
  const hold = useStore((s) => s.hold);
  const toggleBreath = useStore((s) => s.toggleBreath);
  const voiced = useStore((s) => s.source.voiced);
  const setSource = useStore((s) => s.setSource);
  return (
    <ActionBar label="Voice" onSpace={() => void toggleBreath()}>
      <PrimaryButton label="Breathe" icon="breath" playing={hold} onClick={() => void toggleBreath()} />
      <Chip on={!voiced} onClick={() => setSource({ voiced: !voiced })}>
        Whisper
      </Chip>
    </ActionBar>
  );
}

const showPlayVowels = false;

function PlayRight() {
  return (
    <div className="right right-play">
      <VocalScopes showsSpectrum controls={<PlayActions />} />
      {showPlayVowels && (
        <Screen className="s-vowels" title="Vowels" sub="F1 / F2">
          <VowelMap />
        </Screen>
      )}
    </div>
  );
}

export function App() {
  const show = showId();
  if (show)
    return (
      <Suspense fallback={null}>
        <DuetPage id={show} />
      </Suspense>
    );
  return <Wall />;
}

function Wall() {
  const mode = useStore((s) => s.mode);
  const wall = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const display = wall.current;
    const sing = display?.querySelector(".right-sing");
    if (!display || !sing) return;
    const speak = display.querySelector(".speak-height-reference .speak-display");
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const property = entry.target === sing ? "--sing-display-height" : "--speak-display-height";
        const height = entry.borderBoxSize[0]?.blockSize ?? 0;
        if (height > 0) display.style.setProperty(property, height + "px");
        else display.style.removeProperty(property);
      }
    });
    observer.observe(sing, { box: "border-box" });
    if (speak) observer.observe(speak, { box: "border-box" });
    return () => {
      observer.disconnect();
      display.style.removeProperty("--sing-display-height");
      display.style.removeProperty("--speak-display-height");
    };
  }, [mode]);

  return (
    <div className={`app text-colors mode-${mode}${inPlugin ? " in-plugin" : ""}`}>
      <TopBar />
      <main className="voice-workspace">
        {mode !== "bestiary" && (
          <PerformanceControlPanel mode={mode}>
            {mode === "play" ? <VoiceControls /> : mode === "speak" ? <PerformanceEncoderPages label="Voice" columns={0} pages={[{ name: "Output", encoders: [] }]} /> : mode === "sing" ? <SongControls /> : <BeatboxTempoControls />}
          </PerformanceControlPanel>
        )}
        <div className={`wall wall-${mode}`} ref={wall}>
          <LeftScreen />
          {mode === "play" ? <PlayRight /> : mode === "speak" ? <SpeakRight /> : mode === "sing" ? <SingRight /> : mode === "beatbox" ? <BeatboxRight /> : <BestiaryRight />}
          {(mode === "play" || mode === "sing" || mode === "beatbox") && <PerformanceKeys key={mode} />}
          {mode !== "sing" && mode !== "bestiary" && (
            <div className="sing-height-reference" aria-hidden="true" inert>
              <SingRight measuresHeightOnly />
            </div>
          )}
          {mode === "beatbox" && !inPlugin && (
            <div className="speak-height-reference" aria-hidden="true" inert>
              <SpeakRight measuresHeightOnly />
            </div>
          )}
        </div>
      </main>
      {inPlugin && <ResizeGrip />}
    </div>
  );
}
