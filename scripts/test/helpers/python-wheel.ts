// A Python wheel for tests, and PyPI's answers for a few of them.
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

// A stored zip with a RECORD, as a build backend writes a pure wheel.
function zip(entries: readonly [string, Buffer][]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const path = Buffer.from(name);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(path.length, 26);
    local.push(head, path, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, path);
    offset += 30 + path.length + data.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

/** A wheel of a package whose module says hello: its file name and bytes. */
export function wheel(name: string, version: string): [string, Buffer] {
  const info = `${name}-${version}.dist-info`;
  const files: [string, Buffer][] = [
    [`${name}/__init__.py`, Buffer.from(`def hello():\n    return "hello from ${name}"\n`)],
    [`${info}/METADATA`, Buffer.from(`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`)],
    [`${info}/WHEEL`, Buffer.from('Wheel-Version: 1.0\nGenerator: chronolog-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n')],
  ];
  const hash = (data: Buffer): string => 'sha256=' + createHash('sha256').update(data).digest('base64url');
  const record = files.map(([path, data]) => `${path},${hash(data)},${data.length}\n`).join('') + `${info}/RECORD,,\n`;
  return [`${name}-${version}-py3-none-any.whl`, zip([...files, [`${info}/RECORD`, Buffer.from(record)]])];
}

export interface StubPypiResult {
  fetchFn(input: string | URL | Request): Promise<Response>;
  asked: string[];
}

/**
 * PyPI's JSON API and file host for `index` (name, version, requirements), as a `fetch`. Anything else fails.
 */
export function stubPypi(index: Record<string, Record<string, readonly string[]>>): StubPypiResult {
  const asked: string[] = [];
  const fetchFn = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    asked.push(url);
    const [, name, version] =
      /^https:\/\/pypi\.org\/pypi\/([^/]+)(?:\/([^/]+))?\/json$/u.exec(url) ??
      /^https:\/\/files\.pythonhosted\.org\/([^/]+)\/([^/]+)\/.+$/u.exec(url) ??
      [];
    if (!name || !index[name] || (version && !index[name][version])) return new Response('', { status: 404 });
    if (url.startsWith('https://files.')) return new Response(new Uint8Array(wheel(name.replaceAll('-', '_'), version)[1]));
    const file = (v: string) => {
      const [filename, bytes] = wheel(name.replaceAll('-', '_'), v);
      return {
        filename,
        url: `https://files.pythonhosted.org/${name}/${v}/${filename}`,
        digests: { sha256: createHash('sha256').update(bytes).digest('hex') },
      };
    };
    return Response.json({
      info: { requires_dist: version ? index[name][version] : null },
      urls: version ? [file(version)] : [],
      releases: Object.fromEntries(Object.keys(index[name]).map(v => [v, [file(v)]])),
    });
  };
  return { fetchFn, asked };
}
