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
  receipt_index?: number | null;
};

export type ProtocolArchiveSource = { id: string; path: string };

/** Use the reminder's current row in place of older copies of that receipt. */
export const selectArchiveEntriesForExport = <T extends ArchiveExportEntry>(
  entries: T[], sources: ProtocolArchiveSource[],
): T[] => {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const current = sources.map(source => byId.get(source.id)).filter((entry): entry is T => Boolean(entry));
  const preferredIds = new Set(current.map(entry => entry.id));
  const filtered = entries.filter(entry => {
    if (preferredIds.has(entry.id)) return true;
    return !current.some(selected =>
      Boolean(selected.source_pdf_path && entry.source_pdf_path === selected.source_pdf_path)
      && Boolean(selected.source_notification_id && entry.source_notification_id)
      && entry.source_notification_id !== selected.source_notification_id
      && (entry.receipt_index ?? 0) === (selected.receipt_index ?? 0)
      && entry.type === selected.type
      && entry.document_date === selected.document_date
      && String(entry.currency || '').trim().toUpperCase() === String(selected.currency || '').trim().toUpperCase()
      && entry.department_name === selected.department_name
      && entry.basis === selected.basis
      && entry.issued_to === selected.issued_to,
    );
  });
  return deduplicateArchiveExportEntries(filtered, preferredIds);
};

/** Collapse copies of the same PDF receipt from recreated notifications.
 * Distinct PDFs are never merged. Multiple identical receipts under one
 * notification remain separate unless another copy of that PDF proves a
 * smaller multiplicity for the same receipt details.
 */
export const archiveReceiptIdentity = (entry: ArchiveExportEntry): string | null => {
  if (!entry.source_pdf_path || !entry.source_notification_id) return null;
  return JSON.stringify([
    entry.source_pdf_path, entry.type, entry.document_date, Number(entry.amount),
    String(entry.currency || '').trim().toUpperCase(),
    entry.department_name || '', entry.basis || '', entry.issued_to || '',
  ]);
};

export const deduplicateArchiveExportEntries = <T extends ArchiveExportEntry>(
  entries: T[], preferredIds: ReadonlySet<string> = new Set(),
): T[] => {
  const groups = new Map<string, Map<string, T[]>>();
  const unlinked: T[] = [];
  for (const entry of entries) {
    const key = archiveReceiptIdentity(entry);
    if (!key || !entry.source_notification_id) {
      unlinked.push(entry);
      continue;
    }
    let sources = groups.get(key);
    if (!sources) groups.set(key, sources = new Map());
    const source = sources.get(entry.source_notification_id) || [];
    source.push(entry);
    sources.set(entry.source_notification_id, source);
  }
  return [...unlinked, ...[...groups.values()].flatMap(sources => {
    const copies = [...sources.values()];
    const count = Math.min(...copies.map(source => source.length));
    const chosen = copies.find(source => source.some(entry => preferredIds.has(entry.id)))
      || copies.find(source => source.length === count)!;
    return [...chosen].sort((a, b) => Number(preferredIds.has(b.id)) - Number(preferredIds.has(a.id))).slice(0, count);
  })];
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
