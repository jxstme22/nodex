function forwardConsoleBookmark() {
  const view = location.hash;
  if (view === '#catalog' || view === '#research') {
    location.replace(`/console${location.search}${view}`);
  }
}

window.addEventListener('hashchange', forwardConsoleBookmark);
forwardConsoleBookmark();
