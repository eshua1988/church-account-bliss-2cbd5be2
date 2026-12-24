export type ArchiveExportEntry = {
  id: string;
  type: 'income' | 'expense';
  amount: number | string;
  currency: string;
  department_name: string | null;
  basis: string | null;
  issued_to: string | null;
  document_date: string;
  source_notification_id?: string | null;
  source_pdf_path?: string | null;
};

/** Collapse copies of the same PDF receipt from recreated notifications.
 * Distinct PDFs are never merged. Multiple identical receipts under one
 * notification remain separate unless another copy of that PDF proves a
 * smaller multiplicity for the same receipt details.
 */
export const deduplicateArchiveExportEntries = <T extends ArchiveExportEntry>(entries: T[]): T[] => {
  const groups = new Map<string, Map<string, T[]>>();
  const unlinked: T[] = [];
  for (const entry of entries) {
    if (!entry.source_pdf_path || !entry.source_notification_id) {
      unlinked.push(entry);
      continue;
    }
    const key = JSON.stringify([
      entry.source_pdf_path, entry.type, entry.document_date, Number(entry.amount),
      String(entry.currency || '').trim().toUpperCase(),
      entry.department_name || '', entry.basis || '', entry.issued_to || '',
    ]);
    let sources = groups.get(key);
    if (!sources) groups.set(key, sources = new Map());
    const source = sources.get(entry.source_notification_id) || [];
    source.push(entry);
    sources.set(entry.source_notification_id, source);
  }
  return [...unlinked, ...[...groups.values()].flatMap(sources =>
    [...sources.values()].sort((a, b) => a.length - b.length)[0],
  )];
};

export const selectProtocolArchiveEntries = <T extends ArchiveExportEntry>(
  entries: T[], sources: Array<{ id: string; path: string }>,
): T[] => {
  const selected = new Map<string, T>();
  for (const source of sources) {
    const exactEntry = source.id && entries.find(entry => entry.id === source.id);
    if (exactEntry) {
      // The reminder updates this exact entry as payments accumulate.
      selected.set(exactEntry.id, exactEntry);
    } else if (source.path) {
      deduplicateArchiveExportEntries(entries.filter(entry => entry.source_pdf_path === source.path))
        .forEach(entry => selected.set(entry.id, entry));
    }
  }
  return [...selected.values()];
};
