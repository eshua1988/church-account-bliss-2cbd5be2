export const ARCHIVE_EXPORT_YEAR_STORAGE_KEY = 'church-archive-export-year';

export const normaliseArchiveExportYear = (value: unknown, fallback = new Date().getFullYear()) => {
  const year = Number(value);
  return Number.isInteger(year) && year >= 1900 && year <= 9999 ? year : fallback;
};

export const loadArchiveExportYear = () => {
  try {
    return normaliseArchiveExportYear(localStorage.getItem(ARCHIVE_EXPORT_YEAR_STORAGE_KEY));
  } catch {
    return new Date().getFullYear();
  }
};

export const saveArchiveExportYear = (year: number) => {
  const value = normaliseArchiveExportYear(year);
  try {
    localStorage.setItem(ARCHIVE_EXPORT_YEAR_STORAGE_KEY, String(value));
    window.dispatchEvent(new CustomEvent('archive-export-year-changed', { detail: value }));
  } catch {
    // Export still works with the selected value when browser storage is unavailable.
  }
  return value;
};
