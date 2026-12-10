import { describe, expect, test } from "vite-plus/test";
import { catalogAppUrl, openPreferringApp } from "../src/lib/links.ts";

describe("catalog app links", () => {
  test("IMDb and Douban entries get app links; others stay on the web", () => {
    expect(catalogAppUrl("imdb", "tt2560140")).toBe("imdb:///title/tt2560140/");
    expect(catalogAppUrl("douban", "26584183")).toBe("douban://douban.com/movie/26584183");
    expect(catalogAppUrl("tmdb", "tv:1429")).toBeNull();
    expect(catalogAppUrl("bangumi", "55770")).toBeNull();
    expect(catalogAppUrl("imdb", "nm0000123")).toBeNull();
  });

  test("falls back to the web page when the app link cannot open", async () => {
    const opened: string[] = [];
    const openApp = async (url: string) => {
      opened.push(url);
      if (url.startsWith("douban:")) throw new Error("Unable to open URL");
    };
    const openWeb = async (url: string) => {
      opened.push(`sheet:${url}`);
    };
    await openPreferringApp(
      "douban://douban.com/movie/1",
      "https://movie.douban.com/subject/1/",
      openApp,
      openWeb,
    );
    expect(opened).toEqual([
      "douban://douban.com/movie/1",
      "sheet:https://movie.douban.com/subject/1/",
    ]);

    opened.length = 0;
    await openPreferringApp(
      "imdb:///title/tt1/",
      "https://www.imdb.com/title/tt1/",
      openApp,
      openWeb,
    );
    expect(opened).toEqual(["imdb:///title/tt1/"]);

    opened.length = 0;
    await openPreferringApp(null, "https://www.themoviedb.org/tv/1429", openApp, openWeb);
    expect(opened).toEqual(["sheet:https://www.themoviedb.org/tv/1429"]);
  });
});
