import { expect, test } from "vite-plus/test";
import { buildApiKeyPermissions, isReviewerRole, parseApiKeyPermissions } from "../src/lib.ts";

test("buildApiKeyPermissions adds submit and review on top of read and report", () => {
  expect(buildApiKeyPermissions(false)).toEqual({ media: ["read", "report"] });
  expect(buildApiKeyPermissions(true)).toEqual({ media: ["read", "report", "submit"] });
  expect(buildApiKeyPermissions(false, true)).toEqual({ media: ["read", "report", "review"] });
  expect(buildApiKeyPermissions(true, true)).toEqual({
    media: ["read", "report", "submit", "review"],
  });
});

test("parseApiKeyPermissions keeps review and drops unknown actions", () => {
  expect(parseApiKeyPermissions('{"media":["read","review","admin","review"]}')).toEqual({
    media: ["read", "review"],
  });
});

test("isReviewerRole accepts only reviewer and owner", () => {
  expect(isReviewerRole("reviewer")).toBe(true);
  expect(isReviewerRole("owner")).toBe(true);
  expect(isReviewerRole("user")).toBe(false);
  expect(isReviewerRole(null)).toBe(false);
  expect(isReviewerRole(undefined)).toBe(false);
});
