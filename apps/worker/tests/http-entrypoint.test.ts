import type { ExecutionContext } from "@cloudflare/workers-types";
import { describe, expect, test } from "vite-plus/test";
import workerDefault, { type BackgroundWorkerEnv } from "../src/index.ts";
import config from "../cloudflare.config.ts";

describe("background worker HTTP surface", () => {
  test("workers.dev and version URLs are disabled", () => {
    expect(config.worker.workersDev).toBe(false);
    expect(config.worker.previewUrls).toBe(false);
  });

  test("an HTTP request is a 404 and does not read bindings", async () => {
    const env = new Proxy({} as BackgroundWorkerEnv, {
      get() {
        throw new Error("fetch handler read env");
      },
    });
    const response = await workerDefault.fetch(
      new Request("https://media-ref-worker.example/"),
      env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });
});
