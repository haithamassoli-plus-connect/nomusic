// Finding and hovering video results for YouTube's hover preview. Shared by
// the live smoke test (hover-preview.mjs) and its local regression in
// interface.mjs.
import { Unavailable } from "./harness.mjs";

// Mixes and playlists can link to /watch too, but use a different preview.
export const thumbnail = ':is(ytd-thumbnail a, a.ytLockupViewModelContentImage)[href^="/watch?v="]:not([href*="&list="])';

// In the page: with no `id`, the ids of the first `limit` videos with a
// rendered thumbnail (or false while there are none); with an `id`, that
// video's rendered thumbnail link now, or null. YouTube keeps some results out
// of the layout and can rebuild the list at any time, so the link is looked up
// again by video each time rather than kept. Offscreen is fine: hover() scrolls.
function pick(thumbnail, id, limit) {
  const videoId = (link) => new URL(link.getAttribute("href"), "https://www.youtube.com").searchParams.get("v");
  const links = [...document.querySelectorAll(thumbnail)].filter((link) => {
    const { width, height } = link.getBoundingClientRect();
    return link.isConnected && width > 0 && height > 0 && link.checkVisibility({ visibilityProperty: true });
  });
  if (id) return links.find((link) => videoId(link) === id) ?? null;
  const ids = [...new Set(links.map(videoId))].slice(0, limit);
  return ids.length > 0 && ids;
}

// The ids of the first few videos with a rendered thumbnail.
export async function renderedVideos(page, { limit = 4, timeout = 15000 } = {}) {
  const found = await page.waitForFunction(pick, { timeout }, thumbnail, null, limit);
  try {
    return await found.jsonValue();
  } finally {
    await found.dispose();
  }
}

// Hover the video's current rendered thumbnail and return its link. Throws
// Unavailable when the video has no rendered thumbnail, or loses it on the way.
export async function hoverVideo(page, id) {
  const handle = await page.evaluateHandle(pick, thumbnail, id, 0);
  const link = handle.asElement();
  if (!link) {
    await handle.dispose();
    throw new Unavailable("no rendered thumbnail");
  }
  try {
    const href = await link.evaluate((el) => el.href);
    await link.hover().catch((error) => {
      throw /detached|not clickable|not visible/i.test(error.message) ? new Unavailable(error.message) : error;
    });
    return href;
  } finally {
    await link.dispose();
  }
}
