// Applies the stored appearance to <html> before first paint, so a dark theme never flashes light. A classic blocking
// script in <head>, served from our own origin (CSP `script-src 'self'`: no inline script). It repeats
// `loadAppearance` + `applyAppearance` of src/app/appearance.ts; test/appearance.test.ts checks they agree.
(function () {
  var root = document.documentElement;
  function read(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }
  function media(query) {
    return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  }
  var theme = read('orbit.theme');
  if (theme !== 'light' && theme !== 'dark' && theme !== 'system') theme = 'system';
  var amoled = read('orbit.amoled') !== '0';
  var stars = read('orbit.stars') !== '0';
  var dark = theme === 'dark' || (theme === 'system' && media('(prefers-color-scheme: dark)'));
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  root.setAttribute('data-amoled', amoled ? '1' : '0');
  root.setAttribute('data-stars', !stars ? 'off' : media('(prefers-reduced-motion: reduce)') ? 'still' : 'on');
})();
