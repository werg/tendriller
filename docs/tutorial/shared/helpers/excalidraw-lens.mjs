// Excalidraw scenes as a format lens. Elements are keyed by id, ordered by
// their fractional `index`, stamped by version/versionNonce/updated. Bound
// text follows its container, and `boundElements` merges as a set.
import { defineLens } from './format-lens.mjs';

/**
 * The parts of an Excalidraw element this lens reads.
 * @typedef {object} Element
 * @property {string} id
 * @property {string} type
 * @property {string} [text]
 * @property {string} [name]
 * @property {string} [containerId]
 * @property {string} [fileId]
 * @property {boolean} [isDeleted]
 * @property {{ elementId?: string } | null} [startBinding]
 * @property {{ elementId?: string } | null} [endBinding]
 */
/** @typedef {{ id: string, mimeType?: string, dataURL?: string, created?: number }} SceneFile */
/** @typedef {{ elements?: Element[], appState?: Record<string, unknown>, files?: SceneFile[] | Record<string, SceneFile> }} Scene */

const nouns = {
  rectangle: 'rectangle', ellipse: 'ellipse', diamond: 'diamond', arrow: 'arrow', line: 'line',
  text: 'text', freedraw: 'drawing', image: 'image', frame: 'frame', magicframe: 'frame',
  embeddable: 'embed', iframe: 'embed',
};
const plurals = { text: 'text boxes', drawing: 'drawings', embed: 'embeds' };
// Selection, scroll, zoom, open menus and tools stay in each window.
const sharedAppState = ['viewBackgroundColor', 'gridModeEnabled'];

/** @param {Element} element @param {Scene} doc */
function boundText(element, doc) {
  const child = doc.elements?.find(item => item.type === 'text' && item.containerId === element.id);
  return child?.text ?? '';
}
/** @param {Element | null | undefined} element @param {Scene} doc @returns {string} */
function title(element, doc, depth = 0) {
  if (!element) return '';
  if (element.type === 'text') return element.text ?? '';
  if (element.type === 'frame' || element.type === 'magicframe') return element.name ?? '';
  const label = boundText(element, doc);
  if (label || depth || !['arrow', 'line'].includes(element.type)) return label;
  const end = (/** @type {'startBinding' | 'endBinding'} */ binding) => doc.elements?.find(item => item.id === element[binding]?.elementId);
  const from = title(end('startBinding'), doc, 1), to = title(end('endBinding'), doc, 1);
  const short = (/** @type {string} */ text) => String(text).trim().split('\n')[0];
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
  persist(/** @type {Scene} */ { elements = [], appState = {}, files = {} }) {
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
      noun: (/** @type {Element} */ element) => nouns[/** @type {keyof typeof nouns} */ (element.type)] ?? element.type ?? 'element',
      plural: noun => plurals[/** @type {keyof typeof plurals} */ (noun)] ?? noun + 's',
      many: 'elements',
      name: (/** @type {Element} */ element, /** @type {Scene} */ doc) => title(element, doc),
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
    const [was, now] = /** @type {(Scene['appState'] | undefined)[]} */ ([before, after]);
    if (was?.viewBackgroundColor !== now?.viewBackgroundColor) return 'Changed the canvas background';
    return 'Changed canvas settings';
  },
});
