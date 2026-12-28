// SPDX-License-Identifier: MIT
/**
 * 1-click Nixpkgs Wasm Package Browser for Chronolog OS Desktop.
 * Shows installed WASI tools + popular installable nixpkgs commands with instant search,
 * 1-click Run in Terminal, and 1-click `pkg add <name>`.
 */
import { badge, button, openDialog } from './desktop-design.ts';

interface NixPackageItem {
  readonly name: string;
  readonly desc: string;
  readonly run: string;
}

/** Curated highlights from the nixpkgs Wasm catalogue (always shown even before a catalogue query). */
const FEATURED_NIX: readonly NixPackageItem[] = Object.freeze([
  { name: 'figlet', desc: 'ASCII banner art generator', run: 'figlet "Chronolog OS"' },
  { name: 'jq', desc: 'Command-line JSON processor', run: 'echo \'{"os":"chronolog","wasm":true}\' | jq .' },
  { name: 'sqlite3', desc: 'Interactive SQLite 3 database CLI', run: 'sqlite3 --version' },
  { name: 'nano', desc: 'Terminal text editor', run: 'nano /mnt/shared/notes.txt' },
  { name: 'bc', desc: 'Arbitrary-precision calculator', run: 'bc' },
  { name: 'rg', desc: 'ripgrep fast recursive search', run: 'rg --version' },
  { name: 'fd', desc: 'Fast & friendly find alternative', run: 'fd --version' },
  { name: 'lua', desc: 'Lua scripting language interpreter', run: 'lua -e "print(\'Hello from Lua Wasm!\')"' },
  { name: 'nasm', desc: 'Netwide Assembler (x86/x64)', run: 'nasm -v' },
  { name: 'nix', desc: 'Evaluate nixpkgs & flakes inside the sandbox', run: 'nix --version' },
  { name: 'tree', desc: 'Visual directory tree listing', run: 'tree /mnt/shared' },
  { name: 'gawk', desc: 'GNU Awk pattern scanning & processing', run: 'gawk --version | head -n 1' },
  { name: 'git', desc: 'Distributed version control', run: 'git --version' },
  { name: 'cc', desc: 'Clang C/C++ compiler targeting WASI', run: 'cc --version | head -n 1' },
  { name: 'python3', desc: 'CPython 3.13 + NumPy/pandas wheelhouse', run: 'python3 -c "import sys; print(sys.version)"' },
  { name: 'js', desc: 'QuickJS JavaScript runtime', run: 'js -e "console.log(6 * 7)"' },
]);

export interface NixPackagesOptions {
  installedPackages: () => string[];
  runInTerminal: (command: string) => unknown;
  isShared: () => boolean;
}

/** Open the Nix Packages browser modal. */
export function openNixPackagesDialog({ installedPackages, runInTerminal, isShared }: NixPackagesOptions) {
  const installed = new Set(installedPackages());
  const byName = new Map<string, NixPackageItem>(FEATURED_NIX.map(p => [p.name, p]));
  for (const name of installed) {
    if (!byName.has(name) && !name.startsWith('nix-catalogue') && name !== 'wheels' && name !== 'wheel-files') {
      byName.set(name, { name, desc: 'Preinstalled WASI tool', run: `${name} --help | head -n 8` });
    }
  }
  const allItems = [...byName.values()].sort((a, b) => {
    const aInst = installed.has(a.name) ? 0 : 1;
    const bInst = installed.has(b.name) ? 0 : 1;
    if (aInst !== bInst) return aInst - bInst;
    return a.name.localeCompare(b.name);
  });

  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:grid;gap:10px;min-width:min(36rem,88vw);max-height:70vh';

  const intro = document.createElement('p');
  intro.style.cssText = 'margin:0;font-size:13px;color:var(--os-muted)';
  intro.textContent = isShared()
    ? `${installed.size} WASI packages installed in this Shared VM. Install more from nixpkgs with 1 click (via pkg add).`
    : `${installed.size} WASI packages ready in your personal (browser-local) desktop. Launch a Shared VM to install extra nixpkgs tools via pkg add.`;

  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'os-input';
  search.placeholder = 'Filter packages (e.g. figlet, jq, sqlite3, lua, cc)…';
  search.setAttribute('aria-label', 'Filter Nix packages');
  search.style.cssText = 'width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--os-line-strong);background:var(--os-surface-2);color:var(--os-ink);font-size:13px';

  const list = document.createElement('div');
  list.style.cssText = 'display:grid;gap:6px;overflow:auto;max-height:46vh;padding-right:2px';

  let dialogRef: ReturnType<typeof openDialog> | null = null;
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const filtered = q
      ? allItems.filter(p => p.name.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q))
      : allItems;
    const rows = filtered.slice(0, 60).map(item => {
      const isInst = installed.has(item.name);
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:9px;border:1px solid var(--os-line);background:var(--os-surface-2)';
      const info = document.createElement('div');
      info.style.cssText = 'flex:1;min-width:0;display:grid;gap:2px';
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;gap:6px';
      const title = document.createElement('strong');
      title.style.cssText = 'font:650 13px var(--os-font-mono)';
      title.textContent = item.name;
      head.append(title, badge(isInst ? 'Installed' : 'Nixpkgs', isInst ? 'accent' : 'info', { dot: isInst }));
      const desc = document.createElement('span');
      desc.style.cssText = 'font-size:12px;color:var(--os-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      desc.textContent = item.desc;
      info.append(head, desc);

      const actionBtn = isInst
        ? button('▶ Run', {
            size: 'sm',
            variant: 'primary',
            title: `Run ${item.run}`,
            onClick: () => { dialogRef?.close('run'); void runInTerminal(item.run); },
          })
        : button(isShared() ? 'Install' : 'Shared VM only', {
            size: 'sm',
            variant: 'ghost',
            disabled: !isShared(),
            title: isShared() ? `Run pkg add ${item.name} in Terminal` : 'Launch a Shared VM to install extra nixpkgs tools',
            onClick: () => { if (!isShared()) return; dialogRef?.close('install'); void runInTerminal(`pkg add ${item.name}`); },
          });
      row.append(info, actionBtn);
      return row;
    });
    if (q && !filtered.some(p => p.name === q)) {
      const shellQuote = (s: string) => `'${s.replace(/'/gu, "'\\''")}'`;
      const custom = document.createElement('div');
      custom.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:9px;border:1px dashed var(--os-line-strong)';
      const lbl = document.createElement('span');
      lbl.style.cssText = 'font-size:12.5px;color:var(--os-muted)';
      lbl.textContent = `Search or install “${q}” from the full nixpkgs catalogue in Terminal`;
      const go = button(`pkg search ${q}`, {
        size: 'sm',
        variant: 'primary',
        onClick: () => { dialogRef?.close('search'); void runInTerminal(`pkg search ${shellQuote(q)}`); },
      });
      custom.append(lbl, go);
      rows.push(custom);
    }
    list.replaceChildren(...rows);
  };
  search.oninput = render;
  render();
  wrap.append(intro, search, list);
  dialogRef = openDialog({ title: 'Nix Packages (WebAssembly)', body: [wrap], label: 'Nix Packages' });
  queueMicrotask(() => search.focus());
  return dialogRef;
}
