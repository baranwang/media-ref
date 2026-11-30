import { Series } from "remotion";

import { Assistant } from "./scenes/Assistant";
import { Close } from "./scenes/Close";
import { Developer } from "./scenes/Developer";
import { Grow } from "./scenes/Grow";
import { Hook } from "./scenes/Hook";
import { Pain } from "./scenes/Pain";
import { Reveal } from "./scenes/Reveal";
import { Website } from "./scenes/Website";
import { Soundtrack } from "./Soundtrack";

export const FPS = 30;

// The cut sheet: every chapter's length lives here, so the music brief is read off this list.
export const CHAPTERS = [
  { id: "hook", frames: 105, title: "钩子", Scene: Hook },
  { id: "pain", frames: 180, title: "痛点", Scene: Pain },
  { id: "reveal", frames: 90, title: "亮相", Scene: Reveal },
  { id: "website", frames: 600, title: "网站", Scene: Website },
  { id: "assistant", frames: 255, title: "AI 助手", Scene: Assistant },
  { id: "grow", frames: 270, title: "越用越全", Scene: Grow },
  { id: "developer", frames: 210, title: "开发者", Scene: Developer },
  { id: "close", frames: 165, title: "收尾", Scene: Close },
] as const;

export const INTRO_DURATION = CHAPTERS.reduce((sum, c) => sum + c.frames, 0);

export const Intro = () => (
  <>
    <Soundtrack />
    <Series>
      {CHAPTERS.map(({ id, frames, title, Scene }) => (
        <Series.Sequence key={id} durationInFrames={frames} name={title}>
          <Scene />
        </Series.Sequence>
      ))}
    </Series>
  </>
);
