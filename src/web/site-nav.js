const header = document.querySelector('.site-head');
const toggle = header.querySelector('.site-menu-toggle');
const nav = header.querySelector('.site-nav');
const mobile = matchMedia('(max-width: 640px)');

function setOpen(open) {
  toggle.setAttribute('aria-expanded', String(open));
  nav.hidden = mobile.matches && !open;
}

function updateLayout() {
  toggle.hidden = !mobile.matches;
  setOpen(false);
}

header.dataset.menuReady = '';
mobile.addEventListener('change', updateLayout);
updateLayout();

toggle.addEventListener('click', () => {
  const open = toggle.getAttribute('aria-expanded') !== 'true';
  setOpen(open);
  if (open) nav.querySelector('a')?.focus();
});

document.addEventListener('click', (event) => {
  if (mobile.matches && !nav.contains(event.target) && !toggle.contains(event.target)) setOpen(false);
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || toggle.getAttribute('aria-expanded') !== 'true') return;
  setOpen(false);
  toggle.focus();
});
