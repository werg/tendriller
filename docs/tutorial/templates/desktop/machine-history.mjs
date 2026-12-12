import { drawDisplayList } from '@tendriller/kit/helpers/canvas-view';
import { createAppFrame } from './app-frame.mjs';

const $ = id => document.getElementById(id);
const number = new Intl.NumberFormat();
const clock = new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const colors = ['mint','cyan','accent','violet','coral','aqua'].map(name=>'var(--'+name+')');
const node = (tag,text) => { const el = document.createElement(tag); el.textContent = text; return el; };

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

// Shared revisions and local activity have different clocks. This timeline is
// the order observed in one tab. It never writes a historical value to a topic.
export function mountMachineHistory({read, forkProc, canWrite, demo}) {
  const frames = [];
  let serial = 0, selected = null, chosen = null, interval, preview, previewTimer;
  let byteCount = 0, lastKey = '', queued = false, generation = 0, peers = 1;
  const dialog = $('machine-history'), range = $('machine-slider'), graph = $('machine-graph');
  const current = () => selected || frames.at(-1);
  const fields = ['peers','windows','procs','steps','saves','apps'];
  const stat = (name,value) => {
    const text = number.format(value);
    const el = $('stat-' + name);
    if (el.textContent !== text) el.textContent = text;
  };

  function capture() {
    queued = false;
    const {snapshot, local, windows, point, revision, active} = read();
    if (!revision && !windows.length) return;
    const before = frames.at(-1);
    const items = windows.map(w => {
      const proc = (w.isLocal ? local : snapshot.procs)?.[w.pid];
      const saved = (w.kind === 'gui' || w.kind === 'local-app') ? point(w.id) : null;
      const key = JSON.stringify([w.id,w.title,w.pid,proc?.step,proc?.status,proc?.checkpointRoot,saved?.entry.id]);
      const old = before?.items.find(i => i.key === key);
      if (old) return old;
      const item = {id:w.id,title:w.title,kind:w.kind,pid:w.pid,appName:w.appName,isLocal:w.isLocal,
        step:proc?.step,checkpointRoot:proc?.checkpointRoot,status:proc?.status,key,saved,
        summary:saved?.entry.action?.summary || saved?.entry.label || (proc ? 'Step ' + proc.step + ' · ' + proc.status : w.kind)};
      if (proc?.frame && w.kind === 'canvas' && (proc.frame.width ?? 640) <= 2048 && (proc.frame.height ?? 360) <= 2048) {
        const size = JSON.stringify(proc.frame).length * 2;
        if (size <= 1024*1024) { item.frame = proc.frame; item.bytes = size; }
      } else if (typeof proc?.stdout === 'string') item.output = proc.stdout.slice(-3000);
      return item;
    });
    const processes = [...Object.values(snapshot.procs || {}), ...Object.values(local)];
    const metrics = {
      peers, windows:items.length, procs:processes.length,
      steps:processes.reduce((n,p) => n + (Number(p.step)||0),0),
      saves:items.reduce((n,i) => n + (i.saved?.count || 0),0),
      apps:Object.keys(snapshot.wm.apps || {}).length,
    };
    for (const field of fields) stat(field,metrics[field]);
    const key = JSON.stringify([revision?.digest,snapshot.dbRoot,metrics,items.map(i=>i.key)]);
    if (lastKey === key) return;
    lastKey = key;
    const changed = items.filter(i => !before?.items.includes(i));
    const affected = changed.find(i=>i.id === active) || changed.at(-1);
    const closed = before?.items.find(i=>!items.some(j=>j.id===i.id));
    const prior = before?.items.find(i=>i.id===affected?.id);
    const label = affected ? (prior ? affected.summary : 'Opened ' + affected.title) :
      closed ? 'Closed ' + closed.title : !before ? 'Desktop ready' :
      before.metrics.peers !== peers ? 'Peer activity changed' : 'Machine updated';
    const bytes = items.reduce((n,i)=>n+(i.bytes || 0),0);
    const root = revision?.stateRoot || revision?.digest;
    const frame = {serial:++serial,at:Date.now(),items,metrics,bytes,label,focus:affected?.id || active,
      root, db:snapshot.dbRoot, provisional:revision?.basis?.state === 'provisional'};
    frames.push(frame);
    byteCount += bytes;
    while (frames.length > 120 || (frames.length > 1 && byteCount > 16*1024*1024)) byteCount -= frames.shift().bytes;
    $('stat-moments').textContent = number.format(frames.length);
    $('open-machine').disabled = $('show-machine').disabled = false;
    if (dialog.open) {
      if (!selected) show();
      else $('machine-live').textContent = 'Live · +' + (serial-selected.serial);
    }
  }
  function schedule() {
    if (!queued) { queued = true; queueMicrotask(capture); }
  }
  // Pin the whole visible range while inspecting the past, even across eviction.
  let pinned;
  const series = () => pinned || frames;
  function stop() {
    clearInterval(interval);
    interval = null;
    $('machine-play').textContent = '▶ Play';
  }
  function select(index, id) {
    pinned ||= frames.slice();
    selected = pinned[index];
    chosen = id;
    show();
  }
  function clearPreview() {
    generation++;
    clearTimeout(previewTimer);
    preview?.destroy();
    preview = null;
  }
  function inspect(item) {
    clearPreview();
    const host = $('machine-preview'), fork = $('machine-fork');
    host.replaceChildren();
    fork.hidden = true;
    $('machine-caption').textContent = item ? item.title + ' · ' + item.summary : 'No windows were open';
    if (!item) {
      host.append(node('p','Launch a window or play the guided replay to see changes here.'));
      return;
    }
    const saved = item.saved;
    if (item.frame) {
      const canvas = document.createElement('canvas');
      host.append(canvas);
      drawDisplayList(canvas,item.frame);
    } else if (item.output) {
      host.append(node('pre',item.output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'')));
    } else {
      host.append(node('strong',item.title),node('p',item.summary));
      if (!saved && !item.checkpointRoot) host.append(node('small','Window metadata only'));
    }
    if (saved?.app.preview) {
      const token = generation;
      previewTimer = setTimeout(async () => {
        let view;
        const fail = () => {
          if (preview !== view) return;
          clearPreview();
          host.replaceChildren(node('p','This checkpoint is no longer available.'));
          fork.hidden = true;
        };
        try {
          const bytes = await saved.load();
          if (generation !== token || !dialog.open || chosen !== item.id) return;
          host.replaceChildren(node('p','Restoring board…'));
          preview = view = createAppFrame(host,saved.app,crypto.randomUUID(),saved.entry.path,{
            focus(){}, navigate(){}, changed(){},
            async ready() {
              try {
                await view.request('restore',bytes,saved.entry.action?.observed);
                if (preview !== view) return;
                host.querySelector('p')?.remove();
                view.frame.style.opacity = '1';
              } catch { fail(); }
            },
          });
          view.frame.inert = true;
          view.frame.style.opacity = '0';
          view.frame.title = 'Historical board';
        } catch { fail(); }
      },100);
    }
    if ((saved && (item.isLocal || canWrite())) || (item.checkpointRoot && (item.isLocal || canWrite()))) {
      fork.hidden = false;
      fork.textContent = 'Fork ' + item.title;
      fork.onclick = async () => {
        fork.disabled = true;
        stop();
        try {
          if (saved) { await saved.load(); await saved.fork(); }
          else await forkProc(item,{step:item.step,checkpointRoot:item.checkpointRoot});
          dialog.close();
        } catch (error) {
          $('machine-caption').textContent = error.message || 'This point is no longer available.';
        } finally { fork.disabled = false; }
      };
    }
  }

  function draw(data,index) {
    const ids = [...new Set(data.flatMap(f=>f.items.map(i=>i.id)))];
    const lanes = [null,...ids];
    graph.replaceChildren();
    const width = Math.max(430,graph.clientWidth-16), height = lanes.length*32+12;
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('width',width);
    svg.setAttribute('height',height);
    const x = i => 145 + (width-165)*i / Math.max(1,data.length-1);
    const y = i => 22+i*32;
    function shape(tag,attrs) {
      const el = document.createElementNS(svg.namespaceURI,tag);
      for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
      svg.append(el);
      return el;
    }
    for (let i=0;i<data.length;i+=Math.max(1,Math.ceil(data.length/20))) {
      shape('line',{x1:x(i),x2:x(i),y1:4,y2:height-3,stroke:'var(--deck-line-strong)'});
    }
    lanes.forEach((id,lane) => {
      const color = colors[lane%colors.length];
      const values = data.map(f=>id ? f.items.find(w=>w.id===id) : f);
      const first = values.findIndex(Boolean);
      const label = id ? values[first].title : 'Machine';
      shape('text',{x:6,y:y(lane)+4,fill:color}).textContent = label.length>17 ? label.slice(0,16)+'…' : label;
      const parent = values.find(w=>w?.saved)?.saved.entry.parent;
      if (parent) {
        const source = data.slice(0,first).findLastIndex(f=>f.items.some(w=>w.saved?.entry.id===parent));
        const sourceId = data[source]?.items.find(w=>w.saved?.entry.id===parent)?.id;
        const row = lanes.indexOf(sourceId);
        if (row >= 0) shape('path',{d:'M'+x(source)+' '+y(row)+' C'+x(first)+' '+y(row)+' '+x(source)+' '+y(lane)+' '+x(first)+' '+y(lane),stroke:color,fill:'none','stroke-dasharray':'4 3'});
      }
      values.forEach((value,i)=>{
        if (!value) return;
        if (values[i-1]) shape('line',{x1:x(i-1),x2:x(i),y1:y(lane),y2:y(lane),stroke:color,opacity:.45,'stroke-width':2});
        if (value !== values[i-1]) shape('circle',{cx:x(i),cy:y(lane),r:4,fill:color});
      });
    });
    shape('line',{x1:x(index),x2:x(index),y1:3,y2:height-3,stroke:'var(--deck-ink)','stroke-width':2});
    svg.onclick = event => {
      const rect = svg.getBoundingClientRect();
      const i = Math.max(0,Math.min(data.length-1,Math.round((event.clientX-rect.left-145)/(width-165)*(data.length-1))));
      stop(); select(i,lanes[Math.round((event.clientY-rect.top-22)/32)]);
    };
    graph.append(svg);
  }
  function show() {
    const data = series(), frame = current(), index = data.indexOf(frame);
    range.max = String(data.length-1);
    range.value = String(index);
    range.setAttribute('aria-valuetext',frame.label + ' · ' + clock.format(frame.at));
    $('machine-event').textContent = frame.label;
    $('machine-stamp').textContent = '#' + frame.serial + '  ·  ' + clock.format(frame.at);
    $('machine-live').textContent = selected ? 'Live · +' + (serial-frame.serial) : '● Live';
    $('machine-prev').disabled = index <= 0;
    $('machine-next').disabled = index >= data.length-1;
    $('machine-play').disabled = data.length < 2;
    const list = $('machine-items');
    list.replaceChildren();
    const root = frame.root || frame.db;
    $('machine-root').textContent = root ? (frame.provisional ? 'Provisional · ' : 'Revision · ') + root.slice(0,22) + '…' : 'Private session';
    $('machine-root').title = root || '';
    $('machine-totals').textContent = ['peers','windows','procs','steps','saves'].map(k=>frame.metrics[k]+' '+(frame.metrics[k]===1 ? k.slice(0,-1) : k)).join('  ·  ');
    draw(data,index);
    const item = frame.items.find(i=>i.id===chosen) || frame.items.find(i=>i.id===frame.focus) || frame.items[0];
    chosen = item?.id;
    for (const win of frame.items) {
      const button = node('button','');
      button.append(node('b',win.title),node('small',(win.isLocal ? 'Private' : 'Shared') + ' · ' + win.summary));
      button.setAttribute('aria-pressed',String(win===item));
      button.onclick = () => { chosen = win.id; show(); };
      list.append(button);
    }
    if (!frame.items.length) list.append(node('p','Empty desktop'));
    inspect(item);
  }
  function live() { stop(); pinned = selected = chosen = null; show(); }
  for (const id of ['open-machine','show-machine']) $(id).onclick = () => { dialog.showModal(); live(); };
  $('machine-close').onclick = () => dialog.close();
  dialog.onclose = () => { stop(); clearPreview(); pinned = selected = chosen = null; };
  range.oninput = () => {stop();select(Number(range.value));};
  $('machine-prev').onclick = () => {stop();select(Number(range.value)-1);};
  $('machine-next').onclick = () => {stop();select(Number(range.value)+1);};
  $('machine-live').onclick = live;
  $('machine-play').onclick = () => {
    if (interval) return stop();
    if (current() === series().at(-1)) select(0);
    $('machine-play').textContent = 'Ⅱ Pause';
    interval = setInterval(()=>{
      const i = Number(range.value)+1;
      if (i >= series().length) return stop();
      select(i);
    },1000);
  };
  $('machine-demo').onclick = () => {dialog.close();demo();};
  return {schedule, presence(count){peers = count; schedule();}};
}
