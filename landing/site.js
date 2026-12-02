function updateStoreButtons(stores) {
  const ua = navigator.userAgent;
  const hints = navigator.userAgentData;
  const android = hints?.platform === 'Android' || /\bAndroid\b/i.test(ua);
  const firefox = stores.querySelector('[data-store="firefox"]');
  const chrome = stores.querySelector('[data-store="chrome"]');
  if (android) {
    stores.prepend(firefox);
  } else {
    // iPads and Android tablets can identify as desktop Macs or Linux PCs, even with a mouse.
    const possibleTablet = navigator.maxTouchPoints > 0 && /Macintosh|Linux/.test(ua);
    if (possibleTablet || hints?.mobile || /iPhone|iPad|iPod|Mobile/i.test(ua)) return;
  }

  const browser = /\b(Firefox|Chrome|Chromium)\/(\d+)/.exec(ua);
  if (!browser) return;
  const link = browser[1] === 'Firefox' ? firefox : chrome;
  if (Number(browser[2]) < Number(link.dataset.minVersion)) return;
  if (android && /; wv\)/i.test(ua)) return;
  link.querySelector('span').textContent = link.dataset.installLabel;
  link.classList.add('preferred');
  stores.prepend(link);
}

const stores = document.querySelector('.stores');
if (stores) updateStoreButtons(stores);

const language = document.querySelector('.language');
document.addEventListener('click', event => {
  if (!language.contains(event.target)) language.open = false;
});
language.addEventListener('focusout', event => {
  // A tap can blur the opener before the link receives its click.
  if (event.relatedTarget && !language.contains(event.relatedTarget)) language.open = false;
});
language.addEventListener('keydown', event => {
  if (event.key === 'Escape' && language.open) {
    language.open = false;
    language.querySelector('summary').focus();
  }
});

function playVideo(event) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  document.querySelector('.film iframe')?.remove();
  const link = event.currentTarget;
  const player = document.createElement('iframe');
  player.title = link.dataset.videoTitle;
  player.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  player.allowFullscreen = true;
  player.referrerPolicy = 'strict-origin-when-cross-origin';
  player.src = `https://www.youtube-nocookie.com/embed/${link.dataset.videoId}?autoplay=1&playsinline=1&hl=${document.documentElement.lang}`;
  link.before(player);
  player.focus();
}
for (const link of document.querySelectorAll('a[data-video-id]')) {
  link.addEventListener('click', playVideo);
  const faq = link.closest('details');
  faq?.addEventListener('toggle', () => {
    if (!faq.open) faq.querySelector('.film iframe')?.remove();
  });
}
