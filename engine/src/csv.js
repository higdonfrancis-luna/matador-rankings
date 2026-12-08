// Strict RFC 4180 CSV reader and writer. Keeps every cell as a string so the
// original sheet can be written back unchanged apart from the cells we fill.

export function parseCSV(text) {
  text = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [], cell = '', quoted = false, i = 0;
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 2; continue; }
      if (c === '"') { quoted = false; i++; continue; }
      cell += c; i++; continue;
    }
    if (c === '"' && cell === '') { quoted = true; i++; continue; }
    if (c === ',') { row.push(cell); cell = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      row.push(cell); rows.push(row); row = []; cell = '';
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    cell += c; i++;
  }
  if (quoted) throw new Error('CSV has an unclosed quote');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const needsQuotes = v => /[",\r\n]/.test(v);

export function writeCSV(rows) {
  return rows.map(r => r.map(v => {
    const s = String(v ?? '');
    return needsQuotes(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
  }).join(',')).join('\r\n') + '\r\n';
}
