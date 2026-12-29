import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { HttpError } from './http.js';

const inflate = promisify(inflateRaw);
const MAX_PART_BYTES = 50 * 1024 * 1024; // a small file can unpack to something huge

const broken = () => new HttpError(422, 'This does not look like a Word file. Open it in Word, save it as .docx and upload it again.');

// The parts of a .docx, which is a zip file: { read(name) } gives a part's text, or null when it is not there.
const openDocx = (buffer) => {
  const end = buffer.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end === -1 || end + 22 > buffer.length) throw broken();
  const parts = new Map();
  try {
    let at = buffer.readUInt32LE(end + 16);
    for (let left = buffer.readUInt16LE(end + 10); left > 0; left--) {
      if (buffer.readUInt32LE(at) !== 0x02014b50) throw broken();
      const [nameLength, extraLength, commentLength] = [28, 30, 32].map((offset) => buffer.readUInt16LE(at + offset));
      const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
      parts.set(name, { method: buffer.readUInt16LE(at + 10), size: buffer.readUInt32LE(at + 20), header: buffer.readUInt32LE(at + 42) });
      at += 46 + nameLength + extraLength + commentLength;
    }
  } catch {
    throw broken();
  }
  const read = async (name) => {
    const part = parts.get(name);
    if (!part) return null;
    try {
      const start = part.header + 30 + buffer.readUInt16LE(part.header + 26) + buffer.readUInt16LE(part.header + 28);
      const bytes = buffer.subarray(start, start + part.size);
      return (part.method === 0 ? bytes : await inflate(bytes, { maxOutputLength: MAX_PART_BYTES })).toString('utf8');
    } catch {
      throw broken();
    }
  };
  return { read, names: [...parts.keys()] };
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) => {
    if (name) return ENTITIES[name] ?? whole;
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

// Turns XML as Word writes it into { name, attrs, children }, where text is a child string. Names keep their prefix.
// Document type definitions are skipped, so a file cannot define or fetch anything.
const parseXml = (xml) => {
  const root = { name: '', attrs: {}, children: [] };
  const open = [root];
  for (const [, comment, data, closing, name, attributes, selfClosing, text] of xml.matchAll(
    /(<!--[^]*?-->|<[?!](?!\[CDATA\[)[^>]*>)|<!\[CDATA\[([^]*?)\]\]>|<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^"'>])*?)(\/?)>|([^<]+)/g,
  )) {
    if (comment) continue;
    if (text !== undefined) open.at(-1).children.push(decode(text));
    else if (data !== undefined) open.at(-1).children.push(data);
    else if (closing) {
      if (open.pop().name !== name) throw broken();
    } else {
      const attrs = {};
      for (const [, key, double, single] of attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[key] = decode(double ?? single);
      const node = { name, attrs, children: [] };
      open.at(-1).children.push(node);
      if (!selfClosing) open.push(node);
    }
  }
  if (open.length !== 1) throw broken();
  return root;
};

const child = (node, name) => node?.children.find((item) => item.name === name);
const childrenOf = (node, name) => node?.children.filter((item) => item.name === name) ?? [];

export { broken, openDocx, parseXml, child, childrenOf };
