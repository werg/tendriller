import { isSigningPublicKeyHex } from '@chronolog/peer-session/browser';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { hash } from './evidence.mjs';

export class MeasurementError extends Error {
  constructor(metric, status = 'blocked') { super(metric); this.metric = metric; this.status = status; }
}
export function need(value, metric) { if (value === undefined || value === null || value === '') throw new MeasurementError(metric); return value; }
export function same(a, b, metric) { if (a !== b) throw new MeasurementError(metric, 'failed'); }
export function at(value, pointer = '') {
  if (!pointer) return value;
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) throw new MeasurementError('invalid-json-pointer', 'failed');
  return pointer.slice(1).split('/').reduce((v, key) => v?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], value);
}
export function inside(directory, path) {
  const rel = relative(directory, path); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../');
}
/** Only this page's canonical entry or its documented immutable publication path. */
export function publicationAddress(value, pageUrl) {
  let url, page;
  try { url = new URL(value); page = new URL(pageUrl); } catch { throw new MeasurementError('browser-page-url', 'failed'); }
  if (url.origin !== page.origin || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(page.pathname))
    throw new MeasurementError('browser-page-url', 'failed');
  const relative = url.pathname.slice(page.pathname.length);
  if (!relative) return { version: null, documentPath: null };
  const match = /^_publications\/([1-9][0-9]*)\/(.+)$/u.exec(relative);
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new MeasurementError('browser-publication-url', 'failed');
  let path; try { path = decodeURIComponent(match[2]); } catch { throw new MeasurementError('browser-document-path', 'failed'); }
  if (path.includes('\\') || path.split('/').some(p => !p || p === '.' || p === '..')) throw new MeasurementError('browser-document-path', 'failed');
  return { version: Number(match[1]), documentPath: path };
}
export function recordFile(base, ref) {
  need(ref?.file, 'record-file');
  const path = resolve(base, ref.file);
  let bytes;
  try {
    if (statSync(path).size > 8 * 1024 * 1024) throw new MeasurementError('record-size', 'failed');
    bytes = readFileSync(path);
  } catch (error) { if (error instanceof MeasurementError) throw error; throw new MeasurementError('record-unavailable'); }
  let value;
  try {
    value = ref.format === 'jsonl' ? bytes.toString().trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : JSON.parse(bytes);
    if (ref.format === 'jsonl') value = value[ref.line === undefined || ref.line === 'last' ? value.length - 1 : ref.line];
  } catch { throw new MeasurementError('record-json', 'failed'); }
  return { value: need(at(value, ref.pointer), 'record-value'), sha256: hash(bytes), path };
}
export function loadObserverConfig(path, request) {
  let config;
  try { config = recordFile('/', { file: path }).value; } catch (error) { throw error; }
  same(config.protocol, 'tendriller-starter-observer-v2', 'observer-config-version');
  same(config.origin, request.origin, 'observer-origin');
  const project = realpathSync(need(config.project, 'observer-project'));
  if (inside(project, realpathSync(path))) throw new MeasurementError('observer-config-inside-model-project', 'failed');
  // The project can be a selected nested directory within the fresh agent's workspace.
  if (!inside(realpathSync(request.project), project)) throw new MeasurementError('native-project-outside-this-run', 'failed');
  const applicationId = need(config.applicationId, 'application-id');
  if (!/^[a-f0-9]{64}$/.test(applicationId)) throw new MeasurementError('application-id-format', 'failed');
  let deviceId;
  const descriptorRef = config.descriptor;
  const descriptor = descriptorRef ? recordFile(project, descriptorRef).value : undefined;
  if (descriptor?.record !== undefined) {
    if (Object.keys(descriptor).length !== 1 || typeof descriptor.record !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(descriptor.record))
      throw new MeasurementError('pinned-descriptor-record', 'failed');
    // Canonical bytes are decoded and signature/application pinned by the public
    // authority verifier, not an ad-hoc JSON/bigint compatibility reader here.
  } else if (descriptor) same(descriptor.payload?.applicationId, applicationId, 'descriptor-application');
  if (config.native) {
    deviceId = typeof config.native.deviceId === 'string' ? config.native.deviceId : recordFile(project, config.native.deviceId).value;
    if (!isSigningPublicKeyHex(need(deviceId, 'native-device-id'))) throw new MeasurementError('native-device-id-format', 'failed');
    if (config.native.module !== undefined || config.native.export !== undefined || config.native.profile !== undefined)
      throw new MeasurementError('native-workspace-attachment-required', 'failed');
  }
  const savedPage = recordFile(project, need(config.handle, 'host-page-record')).value;
  same(savedPage.application?.id, applicationId, 'handle-application');
  if (!/^[a-z2-7]{12}$/.test(savedPage.id ?? '')) throw new MeasurementError('handle-page-id', 'failed');
  const credential = recordFile(project, need(config.credential, 'agent-credential')).value;
  same(credential.service, request.origin, 'credential-origin');
  if (!/^ta_[a-z2-7]{32}$/.test(credential.token ?? '')) throw new MeasurementError('host-credential', 'failed');
  const handle = { ...savedPage, api: request.origin + '/api/agent/pages/' + savedPage.id };
  if (Object.hasOwn(savedPage, 'token')) throw new MeasurementError('page-record-must-not-hold-agent-credential', 'failed');
  const page = new URL(handle.page_url);
  if (page.protocol !== 'https:' || page.username || page.password || page.search || page.hash ||
      !page.hostname.startsWith(handle.id + '.') && !page.hostname.startsWith(handle.id + '--p-') ||
      !/^\/s\/[a-z2-7]{26}\/$/.test(page.pathname)) throw new MeasurementError('handle-page-url', 'failed');
  return { ...config, project, native: config.native ? { ...config.native, project, deviceId } : undefined, descriptor, handle, credential };
}

/** Linux birth token prevents accepting an unrelated process after PID reuse. No signals are sent. */
export function processMeasurement(project, config) {
  if (process.platform !== 'linux') throw new MeasurementError('native-process-platform');
  const pid = Number(typeof config?.pid === 'number' ? config.pid : recordFile(project, need(config?.pid, 'native-pid-file')).value);
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new MeasurementError('native-pid-format', 'failed');
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const cwd = realpathSync(`/proc/${pid}/cwd`);
    same(cwd, project, 'native-process-cwd');
    const command = readFileSync(`/proc/${pid}/cmdline`).toString().split('\0').filter(Boolean);
    if (!Array.isArray(config.argv) || JSON.stringify(config.argv) !== JSON.stringify(command)) throw new MeasurementError('native-process-argv', 'failed');
    return { pid, birth: fields[19], startedAt: new Date(Date.now() - (Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) - Number(fields[19]) / 100) * 1000).toISOString(),
      command, resume: need(config.resume, 'native-resume'), storage: need(config.storage, 'native-storage') };
  } catch (error) { if (error instanceof MeasurementError) throw error; throw new MeasurementError('native-process-unavailable'); }
}

/** A desired transport or stale file is not an observed live connection. */
export function relayTransportMeasurement(record, { process, pageId, deviceId, remoteDeviceId, at = Date.now() }) {
  if (![deviceId, remoteDeviceId].every(isSigningPublicKeyHex) || deviceId === remoteDeviceId) throw new MeasurementError('relay-device-format', 'failed');
  if (!record || typeof record !== 'object') throw new MeasurementError('relay-transport-evidence');
  same(record.protocol, 'tendriller-relay-observation-v1', 'relay-observation-protocol');
  for (const [key, value] of Object.entries({ pid: process.pid, birth: process.birth, pageId, deviceId, remoteDeviceId }))
    same(record[key], value, 'relay-' + key);
  const time = Date.parse(record.observedAt);
  if (!Number.isFinite(time) || time > at + 1000 || at - time > 5000) throw new MeasurementError('relay-observation-not-current');
  if (record.transport !== 'websocket-relay') throw new MeasurementError('relay-not-selected');
  if (!Array.isArray(record.pairs) || record.pairs.length > 16) throw new MeasurementError('relay-pairs', 'failed');
  const pair = record.pairs.find(lanes => Array.isArray(lanes) && lanes.length === 2 &&
    new Set(lanes.map(l => l.lane)).size === 2 && lanes.every(l => ['reliable', 'live'].includes(l.lane) &&
      l.open === true && l.paired === true && l.closed === false && /^[a-f0-9-]{36}$/.test(l.session ?? '')) &&
    lanes[0].session === lanes[1].session && lanes.some(l => l.lane === 'reliable' &&
      Number.isSafeInteger(l.sent) && l.sent > 0 && Number.isSafeInteger(l.received) && l.received > 0));
  need(pair, 'relay-paired-binary-traffic');
  return { transport: record.transport, observedAt: record.observedAt, pid: record.pid, birth: record.birth,
    pageId, deviceId, remoteDeviceId, pair };
}
