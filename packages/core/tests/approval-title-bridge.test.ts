import { describe, expect, test } from "vite-plus/test";
import { areMediaSnapshotsCompatibleForAutoMerge } from "../src/duplicate-merge-policy.ts";

// #445: 豆瓣 39132050 leaves out the artist's name TMDB's tmdb:movie:1832527 puts before the title.
const DOUBAN_TITLE = "THIS SYMPHONY MAY CONTAIN HOPE.";
const TMDB_TITLE = "RAYE: THIS SYMPHONY MAY CONTAIN HOPE.";
const film = (title: string, year = 2026, type: "movie" | "tv" = "movie") => ({
  type,
  title,
  originalTitle: title,
  year,
  seasons: [],
});
// What approval passes both sides once the approved request bridges them.
const bridged = {
  extraTitlesA: [TMDB_TITLE, DOUBAN_TITLE],
  extraTitlesB: [TMDB_TITLE, DOUBAN_TITLE],
};

describe("the titles an approved request bridges (#445)", () => {
  test("each side's own titles alone are not the same title", () => {
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(film(TMDB_TITLE), film(DOUBAN_TITLE), {
        extraTitlesA: [TMDB_TITLE],
        extraTitlesB: [DOUBAN_TITLE],
      }),
    ).toEqual({ compatible: false, reason: "title_mismatch" });
  });

  test("both sides' titles on both sides make them compatible", () => {
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(film(TMDB_TITLE), film(DOUBAN_TITLE), bridged),
    ).toEqual({ compatible: true });
  });

  test("a bridged title still needs the same type and a year within one", () => {
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(film(TMDB_TITLE), film(DOUBAN_TITLE, 2024), bridged),
    ).toEqual({ compatible: false, reason: "year_mismatch" });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(
        film(TMDB_TITLE),
        film(DOUBAN_TITLE, 2026, "tv"),
        bridged,
      ),
    ).toEqual({ compatible: false, reason: "type_mismatch" });
  });
});
