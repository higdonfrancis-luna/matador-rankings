// Reads a Matador rank sheet as it exists today and turns it into keyword jobs.
// The original table is kept untouched so export can write it back exactly,
// changing only the reporting month's cells.

import {parseCSV, writeCSV} from './csv.js';

const MONTHS = {jan: 1, feb: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, oct: 10, nov: 11, november: 11, dec: 12,
  october: 10, september: 9, january: 1, february: 2};

// "Dec '26", "Feb. '26", "Feb'26", "June '26", "May'25", "November '24" -> "2026-12"
export function parseMonthHeader(label) {
  const m = String(label).trim().match(/^([A-Za-z]+)\.?\s*'\s*(\d{2})$/);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  return month ? `20${m[2]}-${String(month).padStart(2, '0')}` : null;
}

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'June', 'July', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function monthLabel(key) {
  const [y, m] = key.split('-');
  return `${MONTH_LABELS[Number(m) - 1]} '${y.slice(2)}`;
}

// A sheet cell becomes {kind, rank}: rank 1-50, "new" (first tracked), or blank/other text.
export function parseCell(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return {kind: 'blank'};
  if (/^new$/i.test(v)) return {kind: 'new'};
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    return n >= 1 && n <= 50 ? {kind: 'rank', rank: n} : n > 50 ? {kind: 'rank', rank: 50} : {kind: 'text', text: v};
  }
  return {kind: 'text', text: v};
}

export function importSheet(text, {name = ''} = {}) {
  const table = parseCSV(text);
  if (!table.length) throw new Error('Sheet is empty');
  const header = table[0];
  const col = label => header.findIndex(h => h.trim().toLowerCase() === label);
  const geoCol = col('geo');
  const kwCol = col('primary keywords');
  if (geoCol < 0 || kwCol < 0) throw new Error('Sheet needs GEO and Primary Keywords columns');
  const popCol = header.findIndex(h => /^pop/i.test(h.trim()));

  // Month columns are the run of month headers right after Primary Keywords.
  // A second block further right (for example a MOZ section) is left alone.
  const months = [];
  for (let c = kwCol + 1; c < header.length; c++) {
    const key = parseMonthHeader(header[c]);
    if (!key) break;
    months.push({col: c, key, label: header[c]});
  }
  if (!months.length) throw new Error('No month columns found after Primary Keywords');

  const keywords = [];
  const population = {};
  for (let r = 1; r < table.length; r++) {
    const row = table[r];
    const geo = (row[geoCol] || '').trim();
    const keyword = (row[kwCol] || '').trim().replace(/\s+/g, ' ');
    if (!keyword) {
      if (geo && popCol >= 0 && (row[popCol] || '').trim()) population[geo] = row[popCol].trim();
      continue;
    }
    const history = {};
    for (const m of months) history[m.key] = parseCell(row[m.col]);
    keywords.push({row: r, geo, keyword, history});
  }

  // The client's website sometimes sits in a side block of the sheet.
  const siteCell = table.flat().find(v => /^https?:\/\/[^\s/]+\.[a-z]{2,}\/?$/i.test(v.trim()));
  const domain = siteCell ? new URL(siteCell.trim()).hostname.replace(/^www\./, '') : null;

  return {name, table, geoCol, kwCol, months, keywords, population, domain};
}

// Write the sheet back, filling one month column. Inserts the column after
// Primary Keywords when the month is new; every other cell stays as it was.
export function exportSheet(sheet, monthKey, values) {
  const table = sheet.table.map(r => [...r]);
  const width = table[0].length;
  for (const r of table) while (r.length < width) r.push('');
  let c = sheet.months.find(m => m.key === monthKey)?.col;
  if (c === undefined) {
    c = sheet.kwCol + 1;
    table.forEach((r, i) => r.splice(c, 0, i === 0 ? monthLabel(monthKey) : ''));
  }
  for (const k of sheet.keywords) {
    if (values.has(k.row)) table[k.row][c] = String(values.get(k.row));
  }
  return writeCSV(table);
}
