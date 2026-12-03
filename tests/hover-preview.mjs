// Live layout check for the hover preview in both YouTube display languages.
// Run from tests/: node hover-preview.mjs
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { firstAvailable, launch, newPage, Unavailable, useWindowedUserAgent, WORK } from "./harness.mjs";

const screenshots = join(WORK, "screenshots");
await mkdir(screenshots, { recursive: true });
const languages = [["en", "ltr"], ["ar", "rtl"]];
const failureFile = (lang, ext) => join(screenshots, `youtube-hover-preview-${lang}-failure.${ext}`);
for (const [lang] of languages) {
  for (const ext of ["png", "json"]) await rm(failureFile(lang, ext), { force: true });
}

const { browser } = await launch({ autoStart: false });
const page = await newPage(browser);
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error?.message ?? error).slice(0, 300)));
const search = "https://www.youtube.com/results?search_query=Tour+of+the+Moon+in+4K";
// Mixes and playlists can link to /watch too, but use a different preview.
const thumbnail = ':is(ytd-thumbnail a, a.ytLockupViewModelContentImage)[href^="/watch?v="]:not([href*="&list="])';
const player = "#inline-preview-player";

async function startPreview(page, lang) {
  // YouTube keeps some results out of the layout. Tag the first few that have a
  // box (offscreen is fine: hover() scrolls them into view), and find each one
  // again by its tag when its turn comes, in case YouTube rebuilt the list.
  let hrefs;
  try {
    const found = await page.waitForFunction((thumbnail) => {
      for (const old of document.querySelectorAll("[data-musicless-candidate]")) delete old.dataset.musiclessCandidate;
      const links = [...document.querySelectorAll(thumbnail)].filter((link) => {
        const { width, height } = link.getBoundingClientRect();
        return width > 0 && height > 0 && link.checkVisibility({ visibilityProperty: true });
      }).slice(0, 4);
      links.forEach((link, index) => { link.dataset.musiclessCandidate = index; });
      return links.length > 0 && links.map((link) => link.href);
    }, { timeout: 15000 }, thumbnail);
    hrefs = await found.jsonValue();
    await found.dispose();
  } catch (error) {
    throw new Error(`${lang}: No rendered video thumbnails in YouTube search results at ${page.url()}`, { cause: error });
  }

  // Search ranking and preview availability vary. Try the first few results,
  // then assert placement on the first preview that actually plays.
  try {
    await firstAvailable(hrefs, async (href, index) => {
      await page.mouse.move(1, 1); // leave any earlier preview
      const link = await page.$(`[data-musicless-candidate="${index}"]`);
      try {
        if (!link || !await link.evaluate((el) => el.isConnected && el.getClientRects().length > 0)) {
          throw new Unavailable("left the results or lost its box");
        }
        await link.hover().catch((error) => {
          throw /detached|not clickable|not visible/i.test(error.message) ? new Unavailable(error.message) : error;
        });
      } finally {
        await link?.dispose();
      }
      try {
        await page.waitForFunction((player) => {
          const video = document.querySelector(`${player} video`);
          return video && !video.paused && video.currentTime > 0.5;
        }, { timeout: 10000 }, player);
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
        const state = await page.evaluate((player) => {
          const video = document.querySelector(`${player} video`);
          return video ? { paused: video.paused, time: video.currentTime, readyState: video.readyState, error: video.error?.code } : null;
        }, player);
        console.warn(`${lang}: Preview playback did not start for ${href}. Video state: ${JSON.stringify(state)}`);
        throw new Unavailable(`playback did not start (video state ${JSON.stringify(state)})`);
      }
      console.log(`${lang}: Playing hover preview for ${href}`);
    });
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    throw new Error(`${lang}: None of ${hrefs.length} YouTube search results played a hover preview at ${page.url()}. ${error.message}`, { cause: error });
  }
}

// Best effort: what the page looked like when a check failed. Nothing here may
// replace the original error.
async function saveFailure(page, lang, error) {
  const saved = [];
  try {
    await page.screenshot({ path: failureFile(lang, "png") });
    saved.push(failureFile(lang, "png"));
  } catch {}
  let state = null;
  try {
    state = await page.evaluate((player) => {
      const host = document.querySelector(player);
      const box = (el) => {
        if (!el) return null;
        const { left, top, width, height } = el.getBoundingClientRect();
        return { left, top, width, height };
      };
      return {
        url: location.href,
        lang: document.documentElement.lang,
        playerDirection: host ? getComputedStyle(host).direction : null,
        player: box(host),
        button: box(host?.querySelector(".musicless-btn")),
      };
    }, player);
  } catch {}
  try {
    const report = { lang, error: error?.message ?? String(error), cause: error?.cause?.message, state, pageErrors: pageErrors.slice(-10) };
    await writeFile(failureFile(lang, "json"), JSON.stringify(report, null, 1));
    saved.push(failureFile(lang, "json"));
  } catch {}
  if (saved.length) console.error(`${lang}: Failure details saved to\n${saved.join("\n")}`);
}

try {
  await useWindowedUserAgent(page);
  await page.goto(search, { waitUntil: "domcontentloaded" });
  for (const [lang, direction] of languages) {
    console.log(`Checking the ${lang} YouTube interface`);
    try {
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
    } catch (error) {
      await saveFailure(page, lang, error);
      throw error;
    }
  }
} finally {
  await browser.close();
}
