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
const thumbnail = "ytd-thumbnail a[href*='nr5Pj6GQL2o'], a.ytLockupViewModelContentImage[href*='nr5Pj6GQL2o']";
const player = "#inline-preview-player";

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
    const target = await page.waitForSelector(thumbnail, { visible: true });
    await target.hover();
    await page.waitForFunction((player) => {
      const video = document.querySelector(`${player} video`);
      return video && !video.paused && video.currentTime > 0.5;
    }, {}, player);
    await page.waitForSelector(`${player} .musicless-btn`, { visible: true });

    const layout = await page.$eval(player, (host) => {
      const card = host.closest("ytd-video-preview");
      const box = host.getBoundingClientRect();
      const midpoint = (box.left + box.right) / 2;
      const side = (el) => {
        const rect = el.getBoundingClientRect();
        return (rect.left + rect.right) / 2 < midpoint ? "left" : "right";
      };
      const button = host.querySelector(".musicless-btn");
      const icon = button.getBoundingClientRect();
      const hit = document.elementFromPoint(icon.left + icon.width / 2, icon.top + icon.height / 2);
      return {
        direction: getComputedStyle(host).direction,
        clickable: getComputedStyle(button).opacity === "1" && button.contains(hit),
        topInset: Math.round(icon.top - box.top),
        sideInset: Math.round(Math.min(icon.left - box.left, box.right - icon.right)),
        musicless: side(button),
        mute: side(card.querySelector(".ytmMuteButtonButton")),
        captions: side(card.querySelector(".ytmClosedCaptioningButtonButton")),
      };
    });
    assert.deepEqual(layout, {
      direction,
      clickable: true,
      topInset: 8,
      sideInset: 8,
      musicless: direction === "ltr" ? "left" : "right",
      mute: direction === "ltr" ? "right" : "left",
      captions: direction === "ltr" ? "right" : "left",
    });
    const path = join(screenshots, `youtube-hover-preview-${lang}.png`);
    await page.screenshot({ path });
    console.log(`${lang}: ${JSON.stringify(layout)}\n${path}`);
  }
} finally {
  await browser.close();
}
