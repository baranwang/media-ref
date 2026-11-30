// Downloads every poster/backdrop the site snapshots reference into public/site/img and writes
// src/site/image-manifest.json (snapshot URL -> path under public/). Douban images go through the
// site's /img/douban proxy, which only exists on the live site, so they are fetched from doubanio directly.
// Run: vpx ./scripts/localize-site-images.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const snapshotDir = path.join(root, "src/site/snapshots");
const imgDir = path.join(root, "public/site/img");
const manifestPath = path.join(root, "src/site/image-manifest.json");
const MAX_BYTES = 200 * 1024;

const IMAGE_URL = /https?:\/\/[^"\s]+?\.(?:jpe?g|png|webp)/g;
const DOUBAN_PROXY = /\/img\/douban\?u=[^"\s]+/g;

// Every image reference in the snapshots, keyed by the exact string the snapshot holds.
const sources = new Map<string, string>();
for (const file of readdirSync(snapshotDir)) {
  const text = readFileSync(path.join(snapshotDir, file), "utf8");
  for (const [key] of text.matchAll(DOUBAN_PROXY)) {
    const u = new URL(key, "https://mediaref.org").searchParams.get("u");
    if (u) sources.set(key, u);
  }
  for (const [key] of text.matchAll(IMAGE_URL)) sources.set(key, key);
}

mkdirSync(imgDir, { recursive: true });
const manifest: Record<string, string> = {};
for (const [key, url] of sources) {
  const ext = path.extname(new URL(url).pathname) || ".jpg";
  const name = `${createHash("sha1").update(url).digest("hex").slice(0, 12)}${ext}`;
  const file = path.join(imgDir, name);
  if (!existsSync(file)) {
    const headers: Record<string, string> = new URL(url).hostname.endsWith("doubanio.com")
      ? { Referer: "https://movie.douban.com/", "User-Agent": "Mozilla/5.0" }
      : { "User-Agent": "Mozilla/5.0" };
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    // Posters only need ~2x the 240px-ish size they show at; shrink anything big.
    if (statSync(file).size > MAX_BYTES) {
      execFileSync("sips", ["-Z", "720", "-s", "formatOptions", "80", file]);
    }
  }
  manifest[key] = `site/img/${name}`;
  console.log(`${statSync(file).size.toString().padStart(8)} B  ${name}  ${url}`);
}
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${Object.keys(manifest).length} entries to ${manifestPath}`);
