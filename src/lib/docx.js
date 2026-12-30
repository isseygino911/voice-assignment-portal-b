import { promisify } from 'node:util';
import { crc32, deflateRawSync, inflateRaw } from 'node:zlib';
import { HttpError } from './http.js';

const CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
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

// The other way round: { name: text } to a .docx.
const packDocx = (parts) => {
  const files = [];
  const index = [];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const [path, content] = [Buffer.from(name), Buffer.from(text)];
    const bytes = deflateRawSync(content);
    // Both headers hold the same fields, the one in the index 2 bytes later.
    const describe = (header, start) => {
      header.writeUInt16LE(20, start); // zip version needed
      header.writeUInt16LE(0x0800, start + 2); // names are UTF-8
      header.writeUInt16LE(8, start + 4); // deflate
      header.writeUInt16LE(0x21, start + 8); // 1 January 1980, the earliest date there is
      header.writeUInt32LE(crc32(content), start + 10);
      header.writeUInt32LE(bytes.length, start + 14);
      header.writeUInt32LE(content.length, start + 18);
      header.writeUInt16LE(path.length, start + 22);
      return header;
    };
    const local = describe(Buffer.alloc(30), 4);
    local.writeUInt32LE(0x04034b50, 0);
    const entry = describe(Buffer.alloc(46), 6);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt32LE(at, 42);
    files.push(local, path, bytes);
    index.push(entry, path);
    at += local.length + path.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(index.length / 2, 8);
  end.writeUInt16LE(index.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(index).length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, ...index, end]);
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

export { CONTENT_TYPE, broken, openDocx, packDocx, parseXml, child, childrenOf };
