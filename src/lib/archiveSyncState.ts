export type ArchivedFile = { id: string; metadata: Record<string, unknown> | null };
export type ArchiveSnapshot = Record<string, string>;

/** Record the exact archive version present at the start of an export. */
export const archiveSnapshot = (notifications: ArchivedFile[]): ArchiveSnapshot => {
  const result: ArchiveSnapshot = {};
  for (const notification of notifications) {
    const metadata = notification.metadata || {};
    if (!metadata.archived_at) continue;
    result[notification.id] = JSON.stringify([
      String(metadata.archived_at), String(metadata.pdf_path || ''),
      String(metadata.transaction_id || ''), String(metadata.archive_type || ''),
      String(metadata.archive_year || ''),
    ]);
  }
  return result;
};

export const newArchiveFiles = (current: ArchiveSnapshot, previous: ArchiveSnapshot | null): number =>
  Object.entries(current).filter(([id, version]) => previous?.[id] !== version).length;

export const pdfExportConfiguration = (target: {
  spreadsheet_id: string; sheet_range: string; period_mode?: string; period_from?: string | null; period_to?: string | null;
}) => JSON.stringify([target.spreadsheet_id, target.sheet_range, target.period_mode || 'day', target.period_from || '', target.period_to || '']);

export const planPdfArchiveSync = (
  current: ArchiveSnapshot, configuration: string,
  state: { configuration: string; files: ArchiveSnapshot } | null,
): { export: boolean; reason?: string } => {
  if (Object.keys(current).length === 0) return { export: false, reason: 'В архиве нет PDF-файлов' };
  const previous = state?.configuration === configuration ? state.files : null;
  if (newArchiveFiles(current, previous) === 0) return { export: false, reason: 'Новых архивных PDF-файлов нет' };
  return { export: true };
};

export const needsCloudArchiveSync = (notification: ArchivedFile): boolean => {
  const metadata = notification.metadata || {};
  if (!metadata.archived_at) return false;
  if (metadata.cloud_archive_format !== 'yearly-v1') return true;
  if (typeof metadata.cloud_archive_source_archived_at === 'string') {
    return metadata.cloud_archive_source_archived_at !== String(metadata.archived_at)
      || (typeof metadata.cloud_archive_pdf_path === 'string' && metadata.cloud_archive_pdf_path !== String(metadata.pdf_path || ''));
  }
  const archivedAt = Date.parse(String(metadata.archived_at));
  const syncedAt = Date.parse(String(metadata.cloud_archive_synced_at || ''));
  if (!Number.isFinite(archivedAt) || !Number.isFinite(syncedAt) || syncedAt < archivedAt) return true;
  return typeof metadata.cloud_archive_pdf_path === 'string'
    && metadata.cloud_archive_pdf_path !== String(metadata.pdf_path || '');
};
