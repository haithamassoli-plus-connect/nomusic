// Safari-only page-world companion to audio.js (listed in tools/safari-manifest.mjs).
// WebKit ignores AudioContext.createMediaElementSource() on MediaSource and
// ManagedMediaSource videos, so audio.js silences the element natively via
// video.muted = true (from the isolated world) and marks
// dataset.musiclessNativeSilence = "1". While marked, this shim presents the
// user's logical mute state (dataset.musiclessUserMuted) to the page, keeps
// native muted = true, and maps iOS native fullscreen speaker toggles to the
// logical mute state.

(() => {
  if (window.__musiclessSafariSilence) return;
  window.__musiclessSafariSilence = true;
  const proto = HTMLMediaElement.prototype;
  const nativeMuted = Object.getOwnPropertyDescriptor(proto, "muted");
  if (!nativeMuted?.get || !nativeMuted.set) return;
  const lastVolume = new WeakMap(); // video -> last observed volume (distinguishes slider drag from speaker tap)

  Object.defineProperty(proto, "muted", {
    ...nativeMuted,
    get() {
      if (this.dataset.musiclessNativeSilence === "1") {
        return this.dataset.musiclessUserMuted === "1";
      }
      return nativeMuted.get.call(this);
    },
    set(value) {
      const next = Boolean(value);
      if (this.dataset.musiclessNativeSilence !== "1") {
        return nativeMuted.set.call(this, next);
      }
      const changed = (this.dataset.musiclessUserMuted === "1") !== next;
      this.dataset.musiclessUserMuted = next ? "1" : "0";
      if (!nativeMuted.get.call(this)) nativeMuted.set.call(this, true);
      if (changed) queueMicrotask(() => this.dispatchEvent(new Event("volumechange")));
    },
  });

  // iOS native fullscreen's speaker button and volume slider flip native muted
  // directly, bypassing the JS setter. Keep native audio silenced; map slider
  // drags (volume changed) to volume === 0 and speaker taps (volume unchanged)
  // to a logical mute toggle so separated vocals follow both without flickering.
  document.addEventListener("volumechange", (event) => {
    const video = event.target;
    if (!(video instanceof HTMLMediaElement)) return;
    const prev = lastVolume.get(video) ?? 1;
    const vol = video.volume;
    lastVolume.set(video, vol);
    if (video.dataset.musiclessNativeSilence !== "1") return;
    if (nativeMuted.get.call(video)) return;
    if (vol !== prev) {
      video.dataset.musiclessUserMuted = vol === 0 ? "1" : "0";
    } else {
      video.dataset.musiclessUserMuted = video.dataset.musiclessUserMuted === "1" ? "0" : "1";
    }
    nativeMuted.set.call(video, true);
  }, true);
})();
