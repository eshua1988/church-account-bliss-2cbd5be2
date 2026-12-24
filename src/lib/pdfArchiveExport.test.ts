import assert from 'node:assert/strict';
import { it } from 'node:test';
import { deduplicateArchiveExportEntries, type ArchiveExportEntry } from './pdfArchiveExport.ts';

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
