// Runs before the first paint; defaults to Light mode unless the user chooses Dark or System.
(function () {
  var t = localStorage.getItem('lx-theme') || 'light';
  var resolved = t === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : (t === 'dark' ? 'dark' : 'light');
  var el = document.documentElement;
  el.dataset.theme = resolved;
  el.style.colorScheme = resolved;
})();
