import assert from 'node:assert/strict';
import { it } from 'node:test';
import { deduplicateArchiveExportEntries, selectArchiveEntriesForExport, selectProtocolArchiveEntries, type ArchiveExportEntry } from './pdfArchiveExport.ts';

const entry = (id: string, pdf: string, source: string, amount: number, currency = 'PLN'): ArchiveExportEntry => ({
  id, source_pdf_path: pdf, source_notification_id: source, amount, currency,
  type: 'income', department_name: null, basis: null, issued_to: 'Тест', document_date: '2026-01-01',
});

it('removes recovered copies but preserves different receipts, files and intentional repeated receipts', () => {
  const entries = [
    entry('a', 'pdf1', 'original', 100), entry('b', 'pdf1', 'original', 100),
    entry('c', 'pdf1', 'recovered', 100), entry('d', 'pdf1', 'recovered', 100),
    entry('e', 'pdf1', 'recovered', 100), entry('f', 'pdf1', 'recovered', 100),
    entry('g', 'pdf1', 'original', 20, 'USD'), entry('h', 'pdf1', 'recovered', 20, 'USD'),
    entry('i', 'pdf2', 'other', 100),
  ];
  const result = deduplicateArchiveExportEntries(entries);
  assert.equal(result.length, 4);
  assert.equal(result.filter(item => item.source_pdf_path === 'pdf1' && item.amount === 100).length, 2);
  assert.ok(result.some(item => item.currency === 'USD'));
  assert.ok(result.some(item => item.source_pdf_path === 'pdf2'));
});

it('counts four recovered copies of one protocol once while retaining payments on different dates', () => {
  const first = entry('a', 'protocol', 'original-1', 5000);
  const copies = [
    first,
    { ...first, id: 'b', source_notification_id: 'original-2' },
    { ...first, id: 'c', source_notification_id: 'restored' },
    { ...first, id: 'd', source_notification_id: 'restored' },
    { ...first, id: 'e', source_notification_id: 'next-payment', document_date: '2026-02-01' },
  ];
  const result = deduplicateArchiveExportEntries(copies);
  assert.equal(result.length, 2);
  assert.equal(result.reduce((sum, item) => sum + Number(item.amount), 0), 10000);
});

it('uses the exact reminder entry even if stale PDF copies have different amounts', () => {
  const current = entry('actual', 'protocol', 'original', 5000);
  const stale = entry('copy', 'protocol', 'recovered', 4000);
  const other = entry('separate', 'other-pdf', 'other', 1000);
  const result = selectProtocolArchiveEntries([stale, current, other], [
    { id: 'actual', path: 'protocol' },
    { id: 'separate', path: 'other-pdf' },
  ]);
  assert.deepEqual(result.map(item => item.id), ['actual', 'separate']);
  assert.equal(result.reduce((sum, item) => sum + Number(item.amount), 0), 6000);
});

it('falls back to deduplicated PDF entries when the original reminder entry is missing', () => {
  const original = entry('a', 'protocol', 'first', 5000);
  const recovered = entry('b', 'protocol', 'restored', 5000);
  assert.equal(selectProtocolArchiveEntries([original, recovered], [{ id: 'missing', path: 'protocol' }]).length, 1);
});

it('retains the reminder entry when a shorter recovered group is used for the count', () => {
  const entries = [entry('copy', 'protocol', 'recovered', 5000),
    entry('older', 'protocol', 'original', 5000), entry('actual', 'protocol', 'original', 5000)];
  const result = deduplicateArchiveExportEntries(entries, new Set(['actual']));
  assert.deepEqual(result.map(item => item.id), ['actual']);
  assert.deepEqual(selectProtocolArchiveEntries(entries, [{ id: 'actual', path: 'protocol' }]).map(item => item.id), ['actual']);
});

it('deduplicates separately by currency without merging separate PDFs or unlinked entries', () => {
  const entries = [entry('a', 'one', 'first', 100), entry('b', 'one', 'restored', 100),
    entry('c', 'one', 'first', 100, 'USD'), entry('d', 'one', 'restored', 100, 'USD'),
    entry('e', 'two', 'first', 100), { ...entry('f', 'one', 'first', 100), source_notification_id: null }];
  const result = deduplicateArchiveExportEntries(entries);
  assert.equal(result.filter(item => item.currency === 'PLN').length, 3);
  assert.equal(result.filter(item => item.currency === 'USD').length, 1);
});

it('exports the current reminder amount once without removing other receipts or payments', () => {
  const current = { ...entry('current', 'protocol', 'original', 6000), receipt_index: 0 };
  const stale = { ...current, id: 'stale', source_notification_id: 'recovered', amount: 5000 };
  const anotherReceipt = { ...stale, id: 'receipt', receipt_index: 1, amount: 200 };
  const laterPayment = { ...stale, id: 'later', document_date: '2026-02-01', amount: 1000 };
  const anotherPdf = { ...stale, id: 'other', source_pdf_path: 'another-pdf' };
  const result = selectArchiveEntriesForExport([stale, current, anotherReceipt, laterPayment, anotherPdf], [{ id: 'current', path: 'protocol' }]);
  assert.deepEqual(new Set(result.map(item => item.id)), new Set(['current', 'receipt', 'later', 'other']));
  assert.equal(result.find(item => item.id === 'current')?.amount, 6000);
});

it('does not discard entries when the reminder source no longer exists', () => {
  const entries = [entry('one', 'protocol', 'original', 6000), entry('two', 'protocol', 'recovered', 5000)];
  assert.equal(selectArchiveEntriesForExport(entries, [{ id: 'missing', path: 'protocol' }]).length, 2);
});
