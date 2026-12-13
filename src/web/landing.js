// Landing page behaviour: the hero video, scroll reveals, the footer reveal, counters, copy buttons,
// and the real run card in the example phone.
import { mountReceiptCard } from '/receipt-card.js';

const page = document.body;
const footer = document.querySelector('.foot');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

if ('IntersectionObserver' in window) {
  page.setAttribute('data-landing-live', '');
  syncNavbarTheme();
  revealOnScroll();
  pauseOffscreen();
  mountRunCard();
}
revealFooter();
mountHeroVideo();
mountCopyButtons();

function syncNavbarTheme() {
  const navbar = document.querySelector('.site-head');
  const hero = document.querySelector('.hero');
  if (!navbar || !hero) return;
  let observer;
  const watch = () => {
    observer?.disconnect();
    const { top, height } = navbar.getBoundingClientRect();
    const midpoint = Math.max(0, Math.round(top + height / 2));
    const update = () => navbar.toggleAttribute('data-past-hero', hero.getBoundingClientRect().bottom <= midpoint);
    update();
    observer = new IntersectionObserver(update, { rootMargin: `-${midpoint}px 0px 0px 0px` });
    observer.observe(hero);
  };
  watch();
  if ('ResizeObserver' in window) new ResizeObserver(watch).observe(navbar);
}

// The example phone shows the real run card: the frame an MCP Apps host gets, fed a recorded test run. It loads as the
// section comes near. The simplified card stays until the real one has drawn, and stays if it never does.
function mountRunCard() {
  const slot = document.querySelector('[data-run-card]');
  if (!slot) return;
  const observer = new IntersectionObserver(async ([entry]) => {
    if (!entry.isIntersecting) return;
    observer.disconnect();
    try {
      const response = await fetch(slot.dataset.runCard);
      if (!response.ok) return;
      mountReceiptCard(slot, await response.json(), {
        className: 'ph-frame', hostName: 'TracePier landing page', title: 'The TracePier card for a Token Safety Check on BONK',
        onReady: () => slot.setAttribute('data-ready', ''),
      });
    } catch {
      // The simplified card stays.
    }
  }, { rootMargin: '600px 0px' });
  observer.observe(slot);
}

// On wide screens with a mouse, the black footer is revealed from under the page: the layer trails the scroll,
// a page-coloured edge lifts away, and the links and wordmark settle into place. Phones and reduced motion get a still footer.
function revealFooter() {
  const layer = footer?.querySelector('.foot-layer');
  if (!layer) return;
  const motion = window.matchMedia('(min-width: 800px) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
  const names = ['--reveal', '--curtain', '--rise', '--drift'];
  let frame = 0;
  const update = () => {
    frame = 0;
    if (!motion.matches) {
      for (const name of names) footer.style.removeProperty(name);
      return;
    }
    const box = footer.getBoundingClientRect();
    const view = window.innerHeight;
    if (box.top > view * 1.5) return;
    const rest = Math.max(0, view - box.height);
    const settle = Math.max(view * 0.3, rest);
    const progress = Math.max(0, Math.min(1, (view - box.top) / Math.max(1, view - settle)));
    const open = 1 - (1 - progress) ** 2;
    footer.style.setProperty('--reveal', `${(-Math.max(0, Math.min(view, box.top - rest)) * 0.65).toFixed(2)}px`);
    footer.style.setProperty('--curtain', open.toFixed(4));
    footer.style.setProperty('--rise', `${((1 - open) * 60).toFixed(2)}px`);
    footer.style.setProperty('--drift', `${((1 - open) * 80).toFixed(2)}px`);
  };
  const queue = () => { if (!frame) frame = requestAnimationFrame(update); };
  window.addEventListener('scroll', queue, { passive: true });
  window.addEventListener('resize', queue, { passive: true });
  motion.addEventListener('change', queue);
  update();
}

function revealOnScroll() {
  const targets = document.querySelectorAll('[data-r], .stats');
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const target = entry.target;
      target.setAttribute('data-in', '');
      for (const counter of target.querySelectorAll('[data-count]')) countUp(counter);
      observer.unobserve(target);
    }
  }, { rootMargin: '0px 0px -12% 0px', threshold: 0.12 });
  for (const target of targets) observer.observe(target);
}

function countUp(element) {
  const end = Number(element.dataset.count);
  if (!Number.isFinite(end) || element.dataset.counted || reduceMotion.matches) return;
  element.dataset.counted = 'true';
  const started = performance.now();
  const duration = 1100;
  const step = (now) => {
    const progress = Math.min(1, (now - started) / duration);
    element.textContent = String(Math.round(end * (1 - (1 - progress) ** 3)));
    if (progress < 1) requestAnimationFrame(step);
  };
  element.textContent = '0';
  requestAnimationFrame(step);
}

// Play once per visit to the hero. Reduced-motion visitors see the poster.
function mountHeroVideo() {
  const film = document.querySelector('#hero-film');
  if (!film) return;
  // Keep the video and its poster inert on phones, including landscape.
  const compact = window.matchMedia('(max-width: 520px), (max-width: 960px) and (pointer: coarse)');
  let video;
  let onScreen = !('IntersectionObserver' in window);
  let retry;
  const sync = () => {
    retry?.abort();
    if (compact.matches) {
      if (video) {
        video.remove();
        video.removeAttribute('src');
        video.load();
        video = undefined;
      }
      return;
    }
    if (!video) {
      video = document.importNode(film.content.querySelector('video'), true);
      video.defaultMuted = true;
      video.muted = true;
      film.after(video);
    }
    if (reduceMotion.matches || !onScreen || document.hidden) {
      video.pause();
      return;
    }
    if (!video.paused) return;
    if (video.ended) video.currentTime = 0;
    const current = video;
    current.preload = 'auto';
    current.play()?.catch(error => {
      if (error.name !== 'NotAllowedError' || video !== current || !onScreen || document.hidden || reduceMotion.matches) return;
      // Some browsers require a trusted gesture even on muted media.
      retry?.abort();
      retry = new AbortController();
      for (const event of ['pointerdown', 'keydown']) {
        document.addEventListener(event, sync, { once: true, signal: retry.signal });
      }
    });
  };
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; sync(); }).observe(film.closest('.hero'));
  }
  window.addEventListener('pageshow', sync);
  compact.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  reduceMotion.addEventListener('change', sync);
  sync();
}

// Looping CSS animations stop while their section is off screen.
function pauseOffscreen() {
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) entry.target.toggleAttribute('data-landing-offscreen', !entry.isIntersecting);
  });
  for (const section of document.querySelectorAll('.lp > section, .foot')) observer.observe(section);
}

function mountCopyButtons() {
  const status = document.querySelector('#copy-status');
  for (const button of document.querySelectorAll('[data-copy]')) {
    const caption = button.querySelector('span') ?? button;
    const label = caption.textContent;
    let reset;
    button.addEventListener('click', async () => {
      const source = document.querySelector(button.dataset.copy);
      if (!source) return;
      try {
        await navigator.clipboard.writeText(source.textContent.trim());
        caption.textContent = 'Copied';
        button.setAttribute('data-copied', '');
        if (status) status.textContent = 'Setup line copied.';
        clearTimeout(reset);
        reset = setTimeout(() => {
          caption.textContent = label;
          button.removeAttribute('data-copied');
        }, 2000);
      } catch {
        const range = document.createRange();
        range.selectNodeContents(source);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
        if (status) status.textContent = 'The setup line is selected and ready to copy.';
      }
    });
  }
}
