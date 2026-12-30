import { packDocx } from '../src/lib/docx.js';

// Builds a .docx in memory. `body` is what goes inside <w:body>, `styles` inside <w:styles>.
const NAMESPACES = 'xmlns:w="w" xmlns:m="m" xmlns:mc="mc"';
const xml = (name, inside) => `<?xml version="1.0" encoding="UTF-8"?>\n<${name} ${NAMESPACES}>${inside}</${name}>`;

const wordFile = (body, { styles = '', numbering = '', ...parts } = {}) =>
  packDocx({
    'word/document.xml': xml('w:document', `<w:body>${body}</w:body>`),
    'word/styles.xml': xml('w:styles', styles),
    'word/numbering.xml': xml('w:numbering', numbering),
    ...parts,
  });

export { wordFile };
