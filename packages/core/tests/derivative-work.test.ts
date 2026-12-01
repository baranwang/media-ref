import { describe, expect, test } from "vite-plus/test";
import { catalogRuntimeSeconds, derivativeWorkSignal } from "../src/derivative-work.ts";

const episodes = (count: number, title: (i: number) => string, durationSeconds: number) =>
  Array.from({ length: count }, (_, i) => ({ index: i + 1, title: title(i + 1), durationSeconds }));

describe("derivativeWorkSignal (#241)", () => {
  test("Youku 「带你看《牧神记》」: the collection title names a guide", () => {
    expect(
      derivativeWorkSignal(["牧神记 年番2", "牧神记"], {
        title: "带你看《牧神记》",
        featureEpisodes: episodes(610, (i) => `带你看《牧神记》 第${i}话`, 179),
      }),
    ).toMatchObject({ code: "derivative_work_title" });
  });

  test("a plain collection title over 解说 entries", () => {
    expect(
      derivativeWorkSignal(["牧神记"], {
        title: "牧神记",
        featureEpisodes: episodes(10, (i) => `【解说】牧神记 第${i}集`, 600),
      }),
    ).toMatchObject({ code: "derivative_work_episodes" });
  });

  test("a marker the catalog title also has is the work's own name", () => {
    expect(
      derivativeWorkSignal(["一口气看完中国史"], {
        title: "一口气看完中国史",
        featureEpisodes: episodes(10, (i) => `第${i}集`, 600),
      }),
    ).toBeNull();
  });

  test("episodes far shorter than the catalog's runtime, when the catalog lists one", () => {
    const short = { title: "牧神记", featureEpisodes: episodes(52, (i) => `第${i}话`, 180) };
    expect(derivativeWorkSignal(["牧神记"], short, 20 * 60)).toMatchObject({
      code: "episode_duration_too_short",
    });
    // Without a catalog runtime, or for a short-form show, durations decide nothing.
    expect(derivativeWorkSignal(["牧神记"], short, null)).toBeNull();
    expect(derivativeWorkSignal(["牧神记"], short, 5 * 60)).toBeNull();
    // The feature itself passes.
    expect(
      derivativeWorkSignal(
        ["牧神记"],
        { title: "牧神记", featureEpisodes: episodes(52, (i) => `第${i}话`, 1260) },
        20 * 60,
      ),
    ).toBeNull();
  });

  test("catalogRuntimeSeconds takes the median of listed TMDB runtimes", () => {
    expect(
      catalogRuntimeSeconds([
        { runtimeMinutes: 20 },
        { runtimeMinutes: null },
        { runtimeMinutes: 22 },
        { runtimeMinutes: 21 },
      ]),
    ).toBe(21 * 60);
    expect(catalogRuntimeSeconds([{ runtimeMinutes: 20 }])).toBeNull();
  });
});
