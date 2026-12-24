import assert from 'node:assert/strict';
import { it } from 'node:test';
import { pdfYearLayouts } from '../../supabase/functions/sheets-export/pdfYearLayout.ts';

it('keeps shared departments in place and assigns closed departments to their own year', () => {
  const layouts = pdfYearLayouts([
    ['2027-12-01', '', 'Общий', '10 PLN'],
    ['2027-11-01', '', 'Ремонтный', '20 PLN'],
    ['2026-10-01', '', 'Общий', '30 PLN'],
    ['2026-09-01', '', 'Детский', '40 PLN'],
  ]);
  assert.deepEqual(layouts.get('2027'), ['Общий', 'Ремонтный']);
  assert.deepEqual(layouts.get('2026'), ['Общий', 'Детский']);
});
