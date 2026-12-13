// Light or dark theme. The stored choice overrides the system preference.
export function mountAppearance() {
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const key = 'chronolog.desktop.theme';
  let preference;
  try { preference = localStorage.getItem(key); } catch {}
  const buttons = document.querySelectorAll('[data-theme-toggle]');
  function paint() {
    const dark = preference ? preference === 'dark' : scheme.matches;
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name=theme-color]').content = dark ? '#0e1612' : '#f7f3e8';
    for (const button of buttons) {
      button.textContent = dark ? '☀ Light' : '☾ Dark';
      button.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    }
  }
  for (const button of buttons) button.onclick = () => {
    preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(key,preference); } catch {}
    paint();
  };
  scheme.addEventListener('change',paint);
  paint();
}
