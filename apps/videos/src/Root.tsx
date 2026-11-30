import "./index.css";
import { Composition } from "remotion";
import { FPS, Intro, INTRO_DURATION } from "./videos/intro/Intro";

export const Root = () => (
  <Composition
    id="Intro"
    component={Intro}
    durationInFrames={INTRO_DURATION}
    fps={FPS}
    width={1920}
    height={1080}
  />
);
