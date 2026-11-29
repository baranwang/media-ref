import { Audio, Sequence, staticFile } from "remotion";

// SFX: Mixkit SFX Free License (via video-shotcraft assets/audio/ATTRIBUTION.md).
// Frame of each file's loudest moment, so a cue lands its peak on the visual beat.
const PEAK = {
  "air-woosh-quick": 7,
  "bass-hit-futuristic": 7,
  "bass-hit-short": 2,
  "glitch-virtual-quick": 40,
  "pop-electric": 1,
  "sparkle-touch": 16,
  "ui-confirm-tone": 7,
  "whoosh-fast": 22,
} as const;
type Sfx = keyof typeof PEAK;

// Chapter starts (global frames), read off CHAPTERS in Intro.tsx.
const PAIN = 105;
const REVEAL = 285;
const WEB = 375;
const AI = 975;
const GROW = 1230;
const CLOSE = 1710;

// [beat frame, sound, volume, max frames]
// Only the turning points get a sound; everything else is carried by the music.
// The one deep impact is the mark at 10.03s, where the music drops.
const CUES: [number, Sfx, number, number?][] = [
  // Pain: the two cards clash.
  [PAIN + 22, "bass-hit-short", 0.3],
  [PAIN + 22, "glitch-virtual-quick", 0.3],
  // Reveal: logos sucked in, cut short for a breath of silence, then the mark on the drop.
  [REVEAL + 10, "air-woosh-quick", 0.5, 8],
  [REVEAL + 16, "bass-hit-futuristic", 0.6],
  // Website: the pasted link resolves; the platforms merge into one timeline.
  [WEB + 70, "ui-confirm-tone", 0.5],
  [WEB + 450, "ui-confirm-tone", 0.5],
  // AI assistant: MediaRef is called.
  [AI + 34, "pop-electric", 0.5],
  // Grow: the newly found row.
  [GROW + 240, "ui-confirm-tone", 0.5],
  // Close: mark, url.
  [CLOSE + 8, "whoosh-fast", 0.3],
  [CLOSE + 42, "sparkle-touch", 0.5],
];

export const Soundtrack = () => (
  <>
    <Audio src={staticFile("intro/audio/bgm.mp3")} volume={0.6} />
    {CUES.map(([beat, name, volume, frames], i) => (
      <Sequence key={i} from={beat - PEAK[name]} durationInFrames={frames} layout="none">
        <Audio src={staticFile(`intro/audio/sfx/${name}.mp3`)} volume={volume} />
      </Sequence>
    ))}
  </>
);
