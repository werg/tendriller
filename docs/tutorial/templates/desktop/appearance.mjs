// Appearance settings: theme (match the system, light or dark), motion (match the system,
// reduced or full) and sounds (off by default). Choices are kept in this browser; "system"
// follows the operating system live. Builds its controls into #appearance-settings.
import { PALETTE } from './desktop-design.mjs';
import { desktopSounds } from './desktop-sounds.mjs';

const THEME = 'chronolog.desktop.theme';
const MOTION = 'chronolog.desktop.motion';
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { if (value === 'system') localStorage.removeItem(key); else localStorage.setItem(key, value); } catch {} };

/** The theme to show for a stored preference and the system setting. */
export const resolveTheme = (preference, systemDark) => (preference === 'light' || preference === 'dark' ? preference : systemDark ? 'dark' : 'light');

function choice(doc, { name, legend, options, value, onChange }) {
  const set = doc.createElement('fieldset');
  set.className = 'pop-choice';
  const title = doc.createElement('legend');
  title.textContent = legend;
  const seg = doc.createElement('div');
  seg.className = 'pop-seg';
  for (const [key, text] of options) {
    const label = doc.createElement('label');
    const input = doc.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = key;
    input.checked = key === value;
    input.addEventListener('change', () => { if (input.checked) onChange(key); });
    const span = doc.createElement('span');
    span.textContent = text;
    label.append(input, span);
    seg.append(label);
  }
  set.append(title, seg);
  return set;
}

export function mountAppearance(doc = document) {
  const root = doc.documentElement;
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  let theme = read(THEME) ?? 'system';
  let motion = read(MOTION) ?? 'system';
  const sounds = desktopSounds();
  function paint() {
    const dark = resolveTheme(theme, scheme.matches) === 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    const meta = doc.querySelector('meta[name=theme-color]');
    if (meta) meta.content = dark ? PALETTE.dark.paper : PALETTE.light.paper;
    if (motion === 'system') delete root.dataset.motion; else root.dataset.motion = motion;
  }
  scheme.addEventListener('change', paint);
  paint();
  const host = doc.getElementById('appearance-settings');
  if (!host) return;
  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'pop-toggle';
  const paintSounds = () => {
    toggle.setAttribute('aria-pressed', String(sounds.enabled));
    toggle.textContent = sounds.enabled ? 'On' : 'Off';
  };
  toggle.addEventListener('click', () => { sounds.setEnabled(!sounds.enabled); paintSounds(); });
  paintSounds();
  const soundRow = doc.createElement('div');
  soundRow.className = 'pop-switch';
  const soundText = doc.createElement('span');
  soundText.id = 'sounds-label';
  soundText.textContent = 'Sounds';
  const soundHint = doc.createElement('small');
  soundHint.textContent = 'Quiet sounds when a window opens, for notifications and for errors.';
  soundText.append(soundHint);
  toggle.setAttribute('aria-labelledby', 'sounds-label');
  soundRow.append(soundText, toggle);
  host.replaceChildren(
    choice(doc, { name: 'os-theme', legend: 'Theme', value: theme,
      options: [['system', 'Match system'], ['light', 'Light'], ['dark', 'Dark']],
      onChange: value => { theme = value; write(THEME, value); paint(); } }),
    choice(doc, { name: 'os-motion', legend: 'Motion', value: motion,
      options: [['system', 'Match system'], ['reduce', 'Reduced'], ['full', 'Full']],
      onChange: value => { motion = value; write(MOTION, value); paint(); } }),
    soundRow,
  );
}
