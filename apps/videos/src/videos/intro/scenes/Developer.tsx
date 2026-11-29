import { AbsoluteFill, useCurrentFrame } from "remotion";

import { Caption } from "../Caption";
import { pop, ramp } from "../motion";

// Real call and a trimmed real response: douban 6312211 is 爱情公寓3 (tmdb:tv:68809).
const CODE = `const media = await client.getMedia({ douban: "6312211" })`;
const JSON_LINES: [string, string][] = [
  ['"title"', '"爱情公寓"'],
  ['"iqiyi"', '{ id: "110383301", season: 3, episodes: 1–24 }'],
  ['"tencent"', '{ id: "zaasslvhhyy1sg7", season: 3 }'],
  ['"tmdb"', '"tv:68809"'],
  ['"imdb"', '"tt1862521"'],
];

export const Developer = () => {
  const f = useCurrentFrame();
  const typed = CODE.slice(0, Math.floor(ramp(f, 6, 40, (t) => t) * CODE.length));
  const run = ramp(f, 48, 60);
  const note = pop(f, 40, 8);
  return (
    <AbsoluteFill className="dark items-center justify-center bg-[#0a0a0a] pb-28 font-mono">
      <div
        className="mb-4 ml-[820px] rounded-xl bg-lime-400 px-5 py-2 font-sans text-3xl font-bold text-neutral-950"
        style={{ transform: `scale(${note})`, opacity: Math.min(1, note) }}
      >
        豆瓣 ID · 爱情公寓3 ↓
      </div>
      <div className="w-[1760px] rounded-3xl border border-white/10 bg-neutral-900 px-14 py-10 text-[44px] text-neutral-200 shadow-2xl">
        <span className="text-lime-300">{typed}</span>
        <span style={{ opacity: Math.floor(f / 8) % 2 === 0 ? 1 : 0 }}>▍</span>
      </div>
      <div
        className="mt-8 flex w-[1760px] flex-col gap-4 rounded-3xl border border-white/10 bg-neutral-950 px-14 py-10 text-[40px]"
        style={{ opacity: run, transform: `translateY(${(1 - run) * 30}px)` }}
      >
        {JSON_LINES.map(([k, v], i) => {
          const a = ramp(f, 56 + i * 7, 66 + i * 7);
          const hot = i === 1 || i === 2;
          return (
            <div
              key={k}
              className={hot ? "-mx-3 rounded-lg bg-lime-400/10 px-3" : ""}
              style={{ opacity: a, transform: `translateX(${(1 - a) * 24}px)` }}
            >
              <span className="text-sky-300">{k}</span>
              <span className="text-neutral-500">: </span>
              <span className={hot ? "text-lime-200" : "text-neutral-300"}>{v}</span>
            </div>
          );
        })}
      </div>
      <div className="absolute right-24 bottom-44 font-sans text-3xl tracking-widest text-neutral-500">
        API · SDK · MCP
      </div>
      <Caption text="做影视应用？一行代码就能调用" from={14} />
    </AbsoluteFill>
  );
};
