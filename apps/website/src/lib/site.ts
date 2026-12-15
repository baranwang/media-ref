/** The website's public origin, for absolute URLs in head tags and the sitemap. */
export const SITE_URL = "https://mediaref.org";

/** The iOS app's App Store id (apps/mobile/eas.json `ascAppId`). */
export const APP_STORE_ID = "6844649150";

/** Safari's Smart App Banner; `url` makes its Open button land on the same page in the app. */
export function appBannerMeta(url?: string) {
  const argument = url ? `, app-argument=${url}` : "";
  return { name: "apple-itunes-app", content: `app-id=${APP_STORE_ID}${argument}` };
}
