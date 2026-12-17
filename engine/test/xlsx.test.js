import assert from 'node:assert/strict';
import test from 'node:test';
import { writeXlsx } from '../src/xlsx.js';
import { readXlsx } from './read-xlsx.js';

test('a workbook keeps every tab, number and piece of text it was given', () => {
  const book = readXlsx(writeXlsx([
    { name: 'Results', signed: [2], rows: [['Keyword', 'Rank', 'Change'], ['lawyer <a&b> "near me"', 4, -2], ['blank rank', '', 3]] },
    { name: 'Rank sheet', rows: [['GEO', "Nov '26"], ['02134', 9]] },
  ]));
  assert.deepEqual(book, {
    Results: [['Keyword', 'Rank', 'Change'], ['lawyer <a&b> "near me"', 4, -2], ['blank rank', '', 3]],
    'Rank sheet': [['GEO', "Nov '26"], ['02134', 9]],
  });
});

test('sheet names Excel would refuse are made safe, and columns past Z are lettered AA, AB...', () => {
  const wide = Array.from({ length: 28 }, (_, i) => i);
  const book = readXlsx(writeXlsx([{ name: 'A/B: a name far longer than thirty-one characters', rows: [wide] }]));
  assert.deepEqual(Object.keys(book), ['A B  a name far longer than thi']);
  assert.deepEqual(Object.values(book)[0], [wide.map(String)]);   // a first row is a header, written as text
});
