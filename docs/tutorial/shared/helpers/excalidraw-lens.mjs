// Excalidraw scenes as a format lens. Elements are keyed by id, ordered by
// their fractional `index`, stamped by version/versionNonce/updated. Bound
// text follows its container, and `boundElements` merges as a set.
import { defineLens } from './format-lens.mjs';

const nouns = {
  rectangle: 'rectangle', ellipse: 'ellipse', diamond: 'diamond', arrow: 'arrow', line: 'line',
  text: 'text', freedraw: 'drawing', image: 'image', frame: 'frame', magicframe: 'frame',
  embeddable: 'embed', iframe: 'embed',
};
const plurals = { text: 'text boxes', drawing: 'drawings', embed: 'embeds' };
// Selection, scroll, zoom, open menus and tools stay in each window.
const sharedAppState = ['viewBackgroundColor', 'gridModeEnabled'];

function boundText(element, doc) {
  const child = doc.elements?.find(item => item.type === 'text' && item.containerId === element.id);
  return child?.text ?? '';
}
function title(element, doc, depth = 0) {
  if (!element) return '';
  if (element.type === 'text') return element.text ?? '';
  if (element.type === 'frame' || element.type === 'magicframe') return element.name ?? '';
  const label = boundText(element, doc);
  if (label || depth || !['arrow', 'line'].includes(element.type)) return label;
  const end = binding => doc.elements?.find(item => item.id === element[binding]?.elementId);
  const from = title(end('startBinding'), doc, 1), to = title(end('endBinding'), doc, 1);
  const short = text => String(text).trim().split('\n')[0];
  return from && to ? short(from) + ' → ' + short(to) : '';
}

export const excalidrawLens = defineLens({
  type: 'excalidraw',
  version: 2,
  title: 'Drawing',
  scope: 'Excalidraw scene',
  collections: {
    elements: {
      key: 'id', order: 'index', bookkeeping: ['version', 'versionNonce', 'updated'],
      sets: { boundElements: 'id' }, parent: 'containerId', quiet: ['boundElements', 'status'],
    },
    files: { key: 'id', sorted: true },
  },
  persist({ elements = [], appState = {}, files = {} }) {
    const live = elements.filter(element => element && !element.isDeleted);
    const used = new Set(live.filter(element => element.type === 'image').map(element => element.fileId));
    const list = Array.isArray(files) ? files : Object.values(files ?? {});
    return {
      elements: live,
      appState: Object.fromEntries(sharedAppState.filter(key => appState[key] !== undefined).map(key => [key, appState[key]])),
      files: list.filter(file => file && used.has(file.id))
        .map(({ id, mimeType, dataURL, created }) => ({ id, mimeType, dataURL, created })),
    };
  },
  labels: {
    elements: {
      noun: element => nouns[element.type] ?? element.type ?? 'element',
      plural: noun => plurals[noun] ?? noun + 's',
      many: 'elements',
      name: (element, doc) => title(element, doc),
    },
    files: { silent: true },
  },
  verbs: [
    [['text', 'originalText'], 'Edited'],
    [['points'], 'Reshaped'],
    [['width', 'height'], 'Resized'],
    [['x', 'y'], 'Moved'],
    [['angle'], 'Rotated'],
    [['index'], 'Reordered'],
    [['groupIds'], 'Regrouped'],
    [['frameId'], 'Reframed'],
    [['locked'], 'Locked'],
    [['link'], 'Linked'],
    [['strokeColor', 'backgroundColor', 'fillStyle', 'strokeWidth', 'strokeStyle', 'roughness', 'opacity',
      'roundness', 'fontSize', 'fontFamily', 'textAlign', 'verticalAlign', 'startArrowhead', 'endArrowhead'], 'Restyled'],
  ],
  fieldLabel(field, before, after) {
    if (field !== 'appState') return '';
    if (before?.viewBackgroundColor !== after?.viewBackgroundColor) return 'Changed the canvas background';
    return 'Changed canvas settings';
  },
});
