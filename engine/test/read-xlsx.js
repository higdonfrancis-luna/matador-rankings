// Reads back the workbooks writeXlsx makes (stored, not compressed), for tests: {sheetName: rows of values}.
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';

const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

export function readXlsx(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts = {};
  let at = 0;
  while (view.getUint32(at, true) === 0x04034b50) {
    const size = view.getUint32(at + 18, true), nameLength = view.getUint16(at + 26, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLength));
    const data = bytes.subarray(at + 30 + nameLength, at + 30 + nameLength + size);
    assert.equal(crc32(data), view.getUint32(at + 14, true), `checksum of ${name}`);
    parts[name] = new TextDecoder().decode(data);
    at += 30 + nameLength + size;
  }
  const names = [...parts['xl/workbook.xml'].matchAll(/<sheet name="([^"]*)"/g)].map(m => unescape(m[1]));
  return Object.fromEntries(names.map((name, i) => [name, [...parts[`xl/worksheets/sheet${i + 1}.xml`].matchAll(/<row[^>]*>(.*?)<\/row>/g)]
    .map(([, row]) => {
      const cells = [];
      for (const [, ref, attrs, body] of row.matchAll(/<c r="([A-Z]+)\d+"([^>]*)>(.*?)<\/c>/g)) {
        const col = [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        while (cells.length < col) cells.push('');
        cells.push(attrs.includes('inlineStr') ? unescape(body.match(/<t[^>]*>(.*?)<\/t>/s)[1]) : Number(body.match(/<v>(.*?)<\/v>/)[1]));
      }
      return cells;
    })]));
}
