// Live layout check for the hover preview in both YouTube display languages.
// Run from tests/: node hover-preview.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, newPage, useWindowedUserAgent, WORK } from "./harness.mjs";

const screenshots = join(WORK, "screenshots");
await mkdir(screenshots, { recursive: true });

const { browser } = await launch({ autoStart: false });
const page = await newPage(browser);
const search = "https://www.youtube.com/results?search_query=Tour+of+the+Moon+in+4K";
// Mixes and playlists can link to /watch too, but use a different preview.
const thumbnail = ':is(ytd-thumbnail a, a.ytLockupViewModelContentImage)[href^="/watch?v="]:not([href*="&list="])';
const player = "#inline-preview-player";

async function startPreview(page, lang) {
  try {
    await page.waitForSelector(thumbnail, { visible: true, timeout: 15000 });
  } catch (error) {
    throw new Error(`${lang}: No visible video thumbnails in YouTube search results at ${page.url()}`, { cause: error });
  }

  // Search ranking and preview availability vary. Try the first few results,
  // then assert placement on the first preview that actually plays.
  const candidates = (await page.$$(thumbnail)).slice(0, 4);
  for (const candidate of candidates) {
    const url = await candidate.evaluate((link) => link.href);
    await candidate.hover();
    try {
      await page.waitForFunction((player) => {
        const video = document.querySelector(`${player} video`);
        return video && !video.paused && video.currentTime > 0.5;
      }, { timeout: 10000 }, player);
      console.log(`${lang}: Playing hover preview for ${url}`);
      return;
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
      const state = await page.evaluate((player) => {
        const video = document.querySelector(`${player} video`);
        return video ? { paused: video.paused, time: video.currentTime, readyState: video.readyState, error: video.error?.code } : null;
      }, player);
      console.warn(`${lang}: Preview playback did not start for ${url}. Video state: ${JSON.stringify(state)}`);
      await page.mouse.move(1, 1);
    }
  }
  throw new Error(`${lang}: None of ${candidates.length} YouTube search results played a hover preview at ${page.url()}`);
}

try {
  await useWindowedUserAgent(page);
  await page.goto(search, { waitUntil: "domcontentloaded" });
  for (const [lang, direction] of [["en", "ltr"], ["ar", "rtl"]]) {
    console.log(`Checking the ${lang} YouTube interface`);
    if (lang === "ar") {
      await page.locator('#masthead button[aria-label="Settings"]').click();
      await page.locator("::-p-text(Display language:)").click();
      await page.locator("::-p-text(العربية)").click();
    }
    await page.waitForFunction((lang) => document.documentElement.lang === lang, {}, lang);
    await startPreview(page, lang);
    try {
      await page.waitForFunction((player) => {
        const button = document.querySelector(`${player} .musicless-btn`);
        if (!button) return false;
        const style = getComputedStyle(button);
        const { left, top, width, height } = button.getBoundingClientRect();
        return style.opacity === "1" && style.visibility === "visible" && width > 0 && height > 0 &&
          button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      }, { timeout: 5000 }, player);
    } catch (error) {
      throw new Error(`${lang}: Musicless did not become fully visible and clickable in the playing hover preview`, { cause: error });
    }

    const layout = await page.$eval(player, (host) => {
      const card = host.closest("ytd-video-preview");
      const box = host.getBoundingClientRect();
      const midpoint = (box.left + box.right) / 2;
      const side = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return (rect.left + rect.right) / 2 < midpoint ? "left" : "right";
      };
      const button = host.querySelector(".musicless-btn");
      const icon = button.getBoundingClientRect();
      return {
        direction: getComputedStyle(host).direction,
        topInset: Math.round(icon.top - box.top),
        sideInset: Math.round(Math.min(icon.left - box.left, box.right - icon.right)),
        musicless: side(button),
        mute: side(card?.querySelector(".ytmMuteButtonButton")),
        captions: side(card?.querySelector(".ytmClosedCaptioningButtonButton")),
      };
    });
    assert(layout.mute && layout.captions, `${lang}: YouTube's mute and captions controls were missing from the playing hover preview`);
    assert.deepEqual(layout, {
      direction,
      topInset: 8,
      sideInset: 8,
      musicless: direction === "ltr" ? "left" : "right",
      mute: direction === "ltr" ? "right" : "left",
      captions: direction === "ltr" ? "right" : "left",
    }, `${lang}: Incorrect control placement in the playing YouTube hover preview`);
    const path = join(screenshots, `youtube-hover-preview-${lang}.png`);
    await page.screenshot({ path });
    console.log(`${lang}: ${JSON.stringify(layout)}\n${path}`);
  }
} finally {
  await browser.close();
}
