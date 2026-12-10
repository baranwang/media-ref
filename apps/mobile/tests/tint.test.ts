import { expect, test } from "vite-plus/test";
import { pageTint, rgba } from "../src/lib/tint.ts";

test("pageTint keeps the hue and caps the brightest channel at 28", () => {
  expect(pageTint("#ff8000")).toEqual([16, 8, 0]);
  expect(pageTint("#102030")).toEqual([5, 11, 16]);
  expect(pageTint("#000000")).toEqual([0, 0, 0]);
  expect(pageTint("not a color")).toEqual([0, 0, 0]);
  expect(rgba([1, 2, 3], 0.5)).toBe("rgba(1,2,3,0.5)");
});
