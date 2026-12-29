// Builds a .docx in memory. `body` is what goes inside <w:body>, `styles` inside <w:styles>.
const NAMESPACES = 'xmlns:w="w" xmlns:m="m" xmlns:mc="mc"';
const xml = (name, inside) => `<?xml version="1.0" encoding="UTF-8"?>\n<${name} ${NAMESPACES}>${inside}</${name}>`;

const zip = (parts) => {
  const files = [];
  const index = [];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const [path, bytes] = [Buffer.from(name), Buffer.from(text)];
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(path.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(bytes.length, 20);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(at, 42);
    files.push(local, path, bytes);
    index.push(entry, path);
    at += 30 + path.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, ...index, end]);
};

const wordFile = (body, { styles = '', numbering = '', ...parts } = {}) =>
  zip({
    'word/document.xml': xml('w:document', `<w:body>${body}</w:body>`),
    'word/styles.xml': xml('w:styles', styles),
    'word/numbering.xml': xml('w:numbering', numbering),
    ...parts,
  });

export { wordFile, zip };
