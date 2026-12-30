import { STYLES } from './schema.js';

const BODY = { font: 'Source Serif 4', size: 12, line: 1.7, before: 0, after: 12, bold: false };
const DEFAULT_THEME = {
  normal: BODY,
  title: { ...BODY, size: 26, line: 1.2, after: 14, bold: true },
  h1: { ...BODY, size: 24, line: 1.24, after: 12, bold: true },
  h2: { ...BODY, size: 18, line: 1.3, after: 7, bold: true },
  h3: { ...BODY, font: 'Plus Jakarta Sans', size: 13, line: 1.35, after: 6, bold: true },
};
const LIST_GAP = 4; // points between list items, in documents without styles of their own

// How each paragraph style looks in this document. A Word file brings its own, and may leave some out.
const themeOf = (own) => {
  if (!own) return DEFAULT_THEME;
  return Object.fromEntries(STYLES.map((style) => [style, own[style] ?? { ...DEFAULT_THEME[style], ...(own.normal?.font && { font: own.normal.font }) }]));
};

export { themeOf, LIST_GAP };
