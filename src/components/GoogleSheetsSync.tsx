import { useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { supabase } from '@/integrations/supabase/client';
import { RefreshCw, Settings, Save, ExternalLink, Table2, FileDown, Plus, Trash2 } from 'lucide-react';
import { Transaction } from '@/types/transaction';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/contexts/AuthContext';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { selectArchiveEntriesForExport, type ArchiveExportEntry, type ProtocolArchiveSource } from '@/lib/pdfArchiveExport';
import { archiveSnapshot, planPdfArchiveSync, pdfExportConfiguration, type ArchivedFile, type ArchiveSnapshot } from '@/lib/archiveSyncState';
import { loadArchivedNotificationsForSync } from '@/lib/archiveSyncNotifications';

const DEFAULT_SHEET_RANGE = "A:Z";

interface GoogleSheetsSyncProps {
  transactions: Transaction[];
  expenseCategories?: { id: string; name: string; type: string; sortOrder?: number }[];
  getAllTransactions?: () => Promise<Transaction[]>;
}

export type SheetExport = {
  id: string;
  export_type: 'transactions' | 'pdf';
  spreadsheet_id: string;
  sheet_range: string;
  period_mode?: 'day' | 'week' | 'month' | 'year';
  period_from?: string | null;
  period_to?: string | null;
};

const periodBounds = (mode: SheetExport['period_mode'], from?: string | null, to?: string | null) => {
  const weekStart = (value: string) => {
    const match = value.match(/^(\d{4})-W(\d{2})$/);
    if (!match) return '';
    const jan4 = new Date(Date.UTC(+match[1], 0, 4));
    const monday = new Date(jan4);
    monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (+match[2] - 1) * 7);
    return monday.toISOString().slice(0, 10);
  };
  const valueToDate = (value: string, end: boolean) => {
    if (mode === 'year') return `${value}-${end ? '12-31' : '01-01'}`;
    if (mode === 'month') {
      if (!end) return `${value}-01`;
      const [year, month] = value.split('-').map(Number);
      return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    }
    if (mode === 'week') {
      const start = weekStart(value);
      if (!end || !start) return start;
      const finish = new Date(`${start}T00:00:00Z`);
      finish.setUTCDate(finish.getUTCDate() + 6);
      return finish.toISOString().slice(0, 10);
    }
    return value;
  };
  return { from: from ? valueToDate(from, false) : '', to: to ? valueToDate(to, true) : '' };
};

const isInExportPeriod = (date: Date | string, target?: SheetExport) => {
  if (!target?.period_from && !target?.period_to) return true;
  const value = (date instanceof Date ? date : new Date(date)).toISOString().slice(0, 10);
  const { from, to } = periodBounds(target.period_mode || 'day', target.period_from, target.period_to);
  return (!from || value >= from) && (!to || value <= to);
};

type ExportSyncTransaction = Pick<Transaction, 'id' | 'amount' | 'currency' | 'type' | 'category' | 'departmentName' | 'date' | 'createdAt'>;
type ExportSyncCategory = { id: string; name: string; type: string; sortOrder?: number };
type PdfArchiveExportEntry = ArchiveExportEntry;

type LegacyPdfNotification = {
  id: string;
  type: string;
  user_id: string;
  created_at: string;
  metadata: Record<string, unknown> | null;
};

const normalizeArchiveAmount = (value: unknown) => {
  const normalized = String(value ?? '')
    .replace(/\s/g, '')
    .replace(',', '.')
    .replace(/[^0-9.-]/g, '');
  const amount = Number(normalized);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
};

const normalizeArchiveCurrency = (value: unknown) => {
  const raw = String(value ?? '').trim().toUpperCase();
  if (raw === 'ZŁ' || raw === 'ZL') return 'PLN';
  if (raw === '$') return 'USD';
  if (raw === '€') return 'EUR';
  if (raw === '₴' || raw === 'ГРН') return 'UAH';
  return raw || 'PLN';
};

const normalizeArchiveDate = (value: unknown, fallback: string) => {
  const raw = String(value ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const european = raw.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (european) return `${european[3]}-${european[2]}-${european[1]}`;
  return fallback.slice(0, 10);
};

// Older PDFs were archived before pdf_archive_entries existed. Rebuild their
// accounting rows from notification metadata every time an export runs. The
// unique notification/receipt key makes this repair idempotent.
const recoverLegacyPdfArchiveEntries = async (userId: string) => {
  const data = await loadArchivedNotificationsForSync(userId);

  const rows = ((data || []) as LegacyPdfNotification[]).flatMap(notification => {
    const metadata = notification.metadata || {};
    if (!metadata.archived_at || metadata.archive_entry_deleted || metadata.recovered_source === 'archive') return [];
    const deletedReceiptIndexes = new Set(
      Array.isArray(metadata.deleted_archive_receipt_indices)
        ? metadata.deleted_archive_receipt_indices.map(Number).filter(Number.isInteger)
        : [],
    );
    const receiptValues = Array.isArray(metadata.receipts) && metadata.receipts.length > 0
      ? metadata.receipts.filter((receipt): receipt is Record<string, unknown> => Boolean(receipt) && typeof receipt === 'object')
      : [metadata];
    const archiveType = metadata.archive_type === 'income'
      ? 'income'
      : notification.type === 'deposit' || metadata.document_type === 'deposit'
        ? 'income'
        : 'expense';
    return receiptValues.flatMap((receipt, receiptIndex) => {
      if (deletedReceiptIndexes.has(receiptIndex)) return [];
      const amount = normalizeArchiveAmount(receipt.amount ?? metadata.amount);
      if (amount === null) return [];
      return [{
        user_id: notification.user_id,
        source_notification_id: notification.id,
        receipt_index: receiptIndex,
        type: archiveType,
        amount,
        currency: normalizeArchiveCurrency(receipt.currency ?? metadata.currency),
        category_id: String(receipt.category_id ?? metadata.category_id ?? '') || null,
        department_name: String(receipt.department_name ?? receipt.basis ?? metadata.department_name ?? metadata.basis ?? '') || null,
        basis: String(receipt.basis ?? metadata.basis ?? '') || null,
        issued_to: String(receipt.issued_to ?? metadata.issued_to ?? '') || null,
        source_pdf_path: String(metadata.pdf_path || '') || null,
        document_date: normalizeArchiveDate(receipt.date ?? metadata.date, notification.created_at),
      }];
    });
  });
  if (rows.length === 0) return;
  for (let offset = 0; offset < rows.length; offset += 300) {
    const { error: upsertError } = await (supabase as any)
      .from('pdf_archive_entries')
      .upsert(rows.slice(offset, offset + 300), { onConflict: 'source_notification_id,receipt_index', ignoreDuplicates: true });
    if (upsertError) throw upsertError;
  }
};

const loadPdfArchiveExportEntries = async (userId: string): Promise<PdfArchiveExportEntry[]> => {
  const entries: PdfArchiveExportEntry[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await (supabase as any).from('pdf_archive_entries')
      .select('id, type, amount, currency, department_name, basis, issued_to, document_date, source_notification_id, source_pdf_path, receipt_index')
      .eq('user_id', userId).order('id').range(offset, offset + 499);
    if (error) throw error;
    const page = (data || []) as PdfArchiveExportEntry[];
    entries.push(...page);
    if (page.length < 500) return entries;
  }
};

const loadProtocolArchiveSources = async (userId: string): Promise<ProtocolArchiveSource[]> => {
  const sources: ProtocolArchiveSource[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await (supabase as any).from('reminders')
      .select('recurring_pdf').eq('user_id', userId).not('recurring_pdf', 'is', null)
      .order('id').range(offset, offset + 499);
    if (error) throw error;
    const page = data || [];
    sources.push(...page.map((row: any) => ({ id: String(row.recurring_pdf?.source_entry_id || ''), path: String(row.recurring_pdf?.source_pdf_path || '') })));
    if (page.length < 500) return sources;
  }
};

const PRIMARY_CURRENCY_ORDER = ['PLN', 'USD', 'EUR'];

const normaliseExportCurrency = (currency: string) => currency.trim().toUpperCase() || 'PLN';

const orderExportCurrencies = (transactions: ExportSyncTransaction[]) => {
  const currencies = new Set(transactions.map(transaction => normaliseExportCurrency(transaction.currency)));
  // A currency appears only after the first transaction in it. This keeps an
  // PLN-only sheet compact while preserving deterministic order when USD, EUR,
  // or another currency is later used.
  return [...currencies].sort((left, right) => {
    const leftIndex = PRIMARY_CURRENCY_ORDER.indexOf(left);
    const rightIndex = PRIMARY_CURRENCY_ORDER.indexOf(right);
    if (leftIndex !== -1 || rightIndex !== -1) return (leftIndex === -1 ? Infinity : leftIndex) - (rightIndex === -1 ? Infinity : rightIndex);
    return left.localeCompare(right);
  });
};

const buildTransactionExportValues = (
  transactions: ExportSyncTransaction[],
  _expenseCategories: ExportSyncCategory[],
  target: SheetExport,
) => {
  const exportTransactions = transactions.filter(transaction => isInExportPeriod(transaction.date, target));
  const currencies = orderExportCurrencies(exportTransactions);
  const currencyColumns = currencies.flatMap(currency => [
    { currency, type: 'income' as const, header: `Доход ${currency}` },
    { currency, type: 'expense' as const, header: `Расходы ${currency}` },
  ]);
  const monthlyColumns = currencies.flatMap(currency => [
    { currency, type: 'income' as const, header: `За месяц · Доход ${currency}` },
    { currency, type: 'expense' as const, header: `За месяц · Расходы ${currency}` },
  ]);
  const headers = [
    'Дата',
    ...currencyColumns.map(column => column.header),
    ...monthlyColumns.map(column => column.header),
  ];
  const currencyColumnByKey = new Map(
    currencyColumns.map((column, index) => [`${column.type}:${column.currency}`, index + 1]),
  );
  const monthlyColumnByKey = new Map(
    monthlyColumns.map((column, index) => [`${column.type}:${column.currency}`, index + 1 + currencyColumns.length]),
  );
  const byDate = new Map<string, ExportSyncTransaction[]>();
  const monthlyTotals = new Map<string, { income: Map<string, number>; expense: Map<string, number> }>();

  for (const transaction of exportTransactions) {
    const dayKey = new Date(transaction.date).toISOString().slice(0, 10);
    const sameDay = byDate.get(dayKey) || [];
    sameDay.push(transaction);
    byDate.set(dayKey, sameDay);
    const monthKey = dayKey.slice(0, 7);
    const totals = monthlyTotals.get(monthKey) || { income: new Map<string, number>(), expense: new Map<string, number>() };
    const total = totals[transaction.type].get(normaliseExportCurrency(transaction.currency)) || 0;
    totals[transaction.type].set(normaliseExportCurrency(transaction.currency), total + Number(transaction.amount || 0));
    monthlyTotals.set(monthKey, totals);
  }

  // Newest transactions stay at the top. The monthly total follows the last
  // (oldest) transaction of that month, immediately before the prior month.
  const sortedDates = [...byDate.keys()].sort((left, right) => right.localeCompare(left));
  const rows: Array<Array<string | number>> = [];

  for (const [dateIndex, dayKey] of sortedDates.entries()) {
    const dayRows: Array<Array<string | number>> = [];
    const dayTransactions = [...(byDate.get(dayKey) || [])]
      .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());

    // Dates belong to income rows only. An expense-only day is exported on a
    // row with an empty date cell, as requested.
    for (const transaction of dayTransactions.filter(item => item.type === 'income')) {
      const currency = normaliseExportCurrency(transaction.currency);
      const column = currencyColumnByKey.get(`${transaction.type}:${currency}`);
      if (column === undefined) continue;

      let row = dayRows.find(candidate => !candidate[column]);
      if (!row) {
        row = new Array(headers.length).fill('');
        row[0] = new Date(`${dayKey}T00:00:00`).toLocaleDateString('pl-PL');
        dayRows.push(row);
      }
      row[column] = Number(transaction.amount);
    }
    for (const transaction of dayTransactions.filter(item => item.type === 'expense')) {
      const currency = normaliseExportCurrency(transaction.currency);
      const column = currencyColumnByKey.get(`${transaction.type}:${currency}`);
      if (column === undefined) continue;
      let row = dayRows.find(candidate => !candidate[column]);
      if (!row) {
        row = new Array(headers.length).fill('');
        dayRows.push(row);
      }
      row[column] = Number(transaction.amount);
    }
    rows.push(...dayRows);

    const isLastDateOfMonth = dateIndex === sortedDates.length - 1 || sortedDates[dateIndex + 1].slice(0, 7) !== dayKey.slice(0, 7);
    if (isLastDateOfMonth) {
      const summary = new Array(headers.length).fill('');
      const [year, month] = dayKey.slice(0, 7).split('-');
      const totals = monthlyTotals.get(dayKey.slice(0, 7))!;
      summary[0] = `За месяц: ${month}.${year}`;
      currencies.forEach(currency => {
        summary[monthlyColumnByKey.get(`income:${currency}`)!] = totals.income.get(currency) || 0;
        summary[monthlyColumnByKey.get(`expense:${currency}`)!] = totals.expense.get(currency) || 0;
      });
      rows.push(summary);
    }
  }

  return [headers, ...rows];
};

// A single PDF may contain several receipts. They are stored individually in
// pdf_archive_entries, so never rebuild this export from only the notification
// header metadata (which contains just the first receipt for compatibility).
export const buildPdfArchiveExportRows = (entries: PdfArchiveExportEntry[], target?: SheetExport, sources: ProtocolArchiveSource[] = []) =>
  selectArchiveEntriesForExport(entries, sources)
    .filter(entry => Number.isFinite(Number(entry.amount)) && isInExportPeriod(entry.document_date, target))
    .sort((left, right) => right.document_date.localeCompare(left.document_date))
    .map(entry => {
      const amountWithCurrency = `${Number(entry.amount)} ${entry.currency || 'PLN'}`;
      const income = entry.type === 'income';
      return [
        entry.document_date,
        income ? amountWithCurrency : '',
        income ? '' : (entry.department_name || 'Расход'),
        income ? '' : amountWithCurrency,
        income ? '' : (entry.basis || ''),
        income ? '' : (entry.issued_to || ''),
      ];
    });

/** Rebuild only configured PDF exports. Used after a PDF archive item is deleted. */
export const syncPdfArchiveExportsOnly = async () => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user) throw new Error('Пожалуйста, войдите в систему повторно');
  const [{ data: targets, error: targetsError }, entries, sources] = await Promise.all([
    supabase.from('google_sheet_exports' as any)
      .select('id, export_type, spreadsheet_id, sheet_range, period_mode, period_from, period_to')
      .eq('user_id', session.user.id)
      .eq('export_type', 'pdf'),
    loadPdfArchiveExportEntries(session.user.id),
    loadProtocolArchiveSources(session.user.id),
  ]);
  if (targetsError) throw targetsError;
  const targetsToSync = (targets || []) as SheetExport[];
  for (const target of targetsToSync) {
    const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/sheets-export`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({
        accessToken: session.access_token,
        action: 'archive_pdf_export',
        exportId: target.id,
        values: buildPdfArchiveExportRows(entries, target, sources),
      }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload?.error || `Ошибка экспорта PDF (${response.status})`);
    }
  }
  return targetsToSync.length;
};

export const syncAllConfiguredGoogleSheetExports = async (
  transactions: ExportSyncTransaction[],
  expenseCategories: ExportSyncCategory[],
  getAllTransactions?: () => Promise<Transaction[]>,
  onProgress?: (item: { id: string; title: string; status: 'queued' | 'running' | 'success' | 'error' | 'skipped'; details: string[] }) => void,
  exportIds?: string[],
  signal?: AbortSignal,
  activeSession?: { user: { id: string }; access_token: string },
  pdfCheck?: { notifications: ArchivedFile[] } | { error: string },
) => {
  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException('Синхронизация отменена', 'AbortError');
  };
  throwIfAborted();
  const session = activeSession || (await supabase.auth.getSession()).data.session;
  if (!session?.user) throw new Error('Пожалуйста, войдите в систему повторно');

  const { data: targets, error: targetsError } = await supabase.from('google_sheet_exports' as any)
      .select('id, export_type, spreadsheet_id, sheet_range, period_mode, period_from, period_to')
      .eq('user_id', session.user.id);
  if (targetsError) throw targetsError;

  const savedExports = (targets || []) as SheetExport[];
  // Only exports visible in Settings are run here. Legacy profile fields can
  // point to the same spreadsheet with an old range and would otherwise create
  // a hidden duplicate export on every top-level synchronization.
  const exports = exportIds?.length
    ? savedExports.filter(target => exportIds.includes(target.id))
    : [...savedExports];
  if (exports.length === 0) return { configured: 0, completed: 0, failed: 0, errors: [] as string[] };

  let allTransactionsPromise: Promise<ExportSyncTransaction[]> | null = null;
  let archiveEntries: PdfArchiveExportEntry[] | null = null;
  let protocolSources: ProtocolArchiveSource[] | null = null;
  const currentSnapshot = pdfCheck && 'notifications' in pdfCheck ? archiveSnapshot(pdfCheck.notifications) : null;
  exports.forEach((target, index) => {
    const title = `Google Sheets — ${target.export_type === 'pdf' ? 'PDF-архив' : 'транзакции'}`;
    const location = `${target.spreadsheet_id.slice(0, 12)}… · ${target.sheet_range}`;
    onProgress?.({ id: `sheets-${target.id || index}`, title, status: 'queued', details: [location] });
  });
  const items: Array<{ id: string; title: string; status: 'success' | 'error' | 'skipped'; details: string[] }> = [];
  for (const [index, target] of exports.entries()) {
    throwIfAborted();
    const title = `Google Sheets — ${target.export_type === 'pdf' ? 'PDF-архив' : 'транзакции'}`;
    const location = `${target.spreadsheet_id.slice(0, 12)}… · ${target.sheet_range}`;
    const id = `sheets-${target.id || index}`;
    onProgress?.({ id, title, status: 'running', details: [location] });
    try {
      let config = '';
      if (target.export_type === 'pdf' && !archiveEntries) {
        await recoverLegacyPdfArchiveEntries(session.user.id);
        [archiveEntries, protocolSources] = await Promise.all([
          loadPdfArchiveExportEntries(session.user.id), loadProtocolArchiveSources(session.user.id),
        ]);
      }
      const pdfValues = target.export_type === 'pdf'
        ? buildPdfArchiveExportRows(archiveEntries || [], target, protocolSources || []) : null;
      if (target.export_type === 'pdf' && pdfCheck) {
        if ('error' in pdfCheck) throw new Error(`Не удалось проверить архив: ${pdfCheck.error}`);
        if (!currentSnapshot || Object.keys(currentSnapshot).length === 0) {
          const item = { id, title, status: 'skipped' as const, details: [location, 'В архиве нет PDF-файлов'] };
          items.push(item); onProgress?.(item); continue;
        }
        config = JSON.stringify([pdfExportConfiguration(target), 'protocol-current-v1', pdfValues]);
        const { data: state, error: stateError } = await (supabase as any).from('pdf_sheet_archive_sync_state')
          .select('configuration, files').eq('user_id', session.user.id).eq('export_id', target.id).maybeSingle();
        if (stateError) throw stateError;
        const checkpoint = state?.files && typeof state.files === 'object'
          ? { configuration: String(state.configuration), files: state.files as ArchiveSnapshot } : null;
        const plan = planPdfArchiveSync(currentSnapshot, config, checkpoint);
        if (!plan.export) {
          const item = { id, title, status: 'skipped' as const, details: [location, plan.reason || 'Новых архивных PDF-файлов нет'] };
          items.push(item); onProgress?.(item); continue;
        }
      }
      if (target.export_type === 'transactions' && !allTransactionsPromise) {
        allTransactionsPromise = getAllTransactions ? getAllTransactions() : Promise.resolve(transactions);
      }
      const values = target.export_type === 'transactions'
        ? buildTransactionExportValues(await allTransactionsPromise!, expenseCategories, target)
        : pdfValues!;
      if (target.export_type === 'pdf' && pdfCheck && values.length === 0) {
        const item = { id, title, status: 'skipped' as const, details: [location, 'Нет данных PDF за выбранный период'] };
        items.push(item); onProgress?.(item); continue;
      }
      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/sheets-export`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        signal,
        body: JSON.stringify({
          accessToken: session.access_token,
          action: target.export_type === 'transactions' ? 'write' : 'archive_pdf_export',
          ...(target.id ? { exportId: target.id } : {}),
          values,
        }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload?.error || `Ошибка экспорта ${target.export_type === 'pdf' ? 'PDF' : 'транзакций'} (${response.status})`);
      }
      if (target.export_type === 'pdf' && pdfCheck && currentSnapshot) {
        const { error: saveError } = await (supabase as any).from('pdf_sheet_archive_sync_state').upsert({
          user_id: session.user.id, export_id: target.id, configuration: config, files: currentSnapshot, updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id,export_id' });
        if (saveError) throw new Error(`Таблица обновлена, но отметка синхронизации не сохранена: ${saveError.message}`);
      }
      const item = { id, title, status: 'success' as const, details: [location] };
      items.push(item);
      onProgress?.(item);
    } catch (error) {
      if (signal?.aborted) throw error;
      const item = { id, title, status: 'error' as const, details: [location, error instanceof Error ? error.message : String(error)] };
      items.push(item);
      onProgress?.(item);
    }
  }
  const errors = items.filter(item => item.status === 'error').flatMap(item => item.details.slice(1));
  return { configured: exports.length, completed: items.filter(item => item.status === 'success').length, failed: items.filter(item => item.status === 'error').length, errors, items };
};

export const GoogleSheetsSync = ({ transactions, getAllTransactions, expenseCategories = [] }: GoogleSheetsSyncProps) => {
  const { toast } = useToast();
  const { user } = useAuth();
  const [exportingIds, setExportingIds] = useState<Set<string>>(() => new Set());
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  
  // User-specific settings
  const [spreadsheetId, setSpreadsheetId] = useState('');
  const [archivedPdfSpreadsheetId, setArchivedPdfSpreadsheetId] = useState('');
  const [sheetRange, setSheetRange] = useState(DEFAULT_SHEET_RANGE);
  const [tempSpreadsheetId, setTempSpreadsheetId] = useState('');
  const [tempSheetName, setTempSheetName] = useState('');
  const [tempSheetRange, setTempSheetRange] = useState(DEFAULT_SHEET_RANGE);
  const [tempArchivedPdfSpreadsheetId, setTempArchivedPdfSpreadsheetId] = useState('');
  const [tempArchivedPdfSheetName, setTempArchivedPdfSheetName] = useState('');
  const [tempArchivedPdfSheetRange, setTempArchivedPdfSheetRange] = useState(DEFAULT_SHEET_RANGE);
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [exportType, setExportType] = useState<'transactions' | 'pdf'>('transactions');
  const [exports, setExports] = useState<SheetExport[]>([]);
  const [editingExportId, setEditingExportId] = useState<string | null>(null);
  const [periodMode, setPeriodMode] = useState<SheetExport['period_mode']>('day');
  const [periodFrom, setPeriodFrom] = useState('');
  const [periodTo, setPeriodTo] = useState('');
  const [isLoadingSettings, setIsLoadingSettings] = useState(true);
  
  // Load user settings from profiles table
  useEffect(() => {
    const loadUserSettings = async () => {
      if (!user) return;
      
      setIsLoadingSettings(true);
      try {
        const { data, error } = await supabase
          .from('profiles')
          .select('spreadsheet_id, sheet_range, archived_pdf_spreadsheet_id, archived_pdf_sheet_range')
          .eq('user_id', user.id)
          .maybeSingle();
        
        if (error) {
          console.error('Error loading settings:', error);
        }
        
        const { data: savedExports, error: exportsError } = await supabase
          .from('google_sheet_exports' as any)
          .select('id, export_type, spreadsheet_id, sheet_range, period_mode, period_from, period_to')
          .eq('user_id', user.id)
          .order('created_at');
        if (!exportsError) setExports((savedExports || []) as SheetExport[]);

        if (data) {
          // The migration adds the archive fields. Keep this compatible with clients
          // whose generated Supabase types have not been refreshed yet.
          const profile = data as typeof data & { archived_pdf_spreadsheet_id?: string | null; archived_pdf_sheet_range?: string | null };
          setSpreadsheetId(data.spreadsheet_id || '');
          setSheetRange(data.sheet_range || DEFAULT_SHEET_RANGE);
          setTempSpreadsheetId(data.spreadsheet_id || '');
          // Parse saved sheet_range like "'Data app'!A:I" into name + range
          const saved = data.sheet_range || DEFAULT_SHEET_RANGE;
          const savedMatch = saved.match(/^'?([^'!]+)'?!(.+)$/);
          setTempSheetName(savedMatch ? savedMatch[1] : '');
          setTempSheetRange(savedMatch ? savedMatch[2] : saved);
          // Archive PDF exports deliberately require a separate sheet. Never fall
          // back to the transaction synchronisation sheet.
          setArchivedPdfSpreadsheetId(profile.archived_pdf_spreadsheet_id || '');
          setTempArchivedPdfSpreadsheetId(profile.archived_pdf_spreadsheet_id || '');
          const archiveMatch = (profile.archived_pdf_sheet_range || '').match(/^'?([^'!]+)'?!(.+)$/);
          setTempArchivedPdfSheetName(archiveMatch ? archiveMatch[1] : '');
          setTempArchivedPdfSheetRange(archiveMatch ? archiveMatch[2] : DEFAULT_SHEET_RANGE);
        } else {
          // Profile doesn't exist yet — create it
          await supabase.from('profiles').upsert(
            { user_id: user.id, email: user.email ?? '', display_name: user.email ?? '' },
            { onConflict: 'user_id' }
          );
        }
      } catch (error) {
        console.error('Error loading user settings:', error);
      } finally {
        setIsLoadingSettings(false);
      }
    };

    loadUserSettings();
  }, [user]);

  const saveSettings = async () => {
    if (!user) return;
    
    setIsSavingSettings(true);
    try {
      const isPdf = exportType === 'pdf';
      const inputId = isPdf ? tempArchivedPdfSpreadsheetId : tempSpreadsheetId;
      const name = isPdf ? tempArchivedPdfSheetName : tempSheetName;
      const configuredRange = isPdf ? tempArchivedPdfSheetRange : tempSheetRange;
      const spreadsheet_id = extractSpreadsheetId(inputId);
      if (!spreadsheet_id) throw new Error('Укажите таблицу для экспорта');
      const sheet_range = name.trim() ? `'${name.trim()}'!${configuredRange.trim() || DEFAULT_SHEET_RANGE}` : (configuredRange.trim() || DEFAULT_SHEET_RANGE);
      const fields = { user_id: user.id, export_type: exportType, spreadsheet_id, sheet_range, period_mode: periodMode || 'day', period_from: periodFrom || null, period_to: periodTo || null };
      // Saving an export only changes its configuration.  In particular, do
      // not call Sheets from here: changing the tab, range, or period must
      // never erase the previously exported data.  The selected range is
      // replaced only after the user explicitly starts a synchronisation.
      const request = editingExportId
        ? supabase.from('google_sheet_exports' as any).update(fields as any).eq('id', editingExportId).eq('user_id', user.id)
        : supabase.from('google_sheet_exports' as any).insert(fields as any);
      const { data: savedExport, error } = await request.select('id, export_type, spreadsheet_id, sheet_range, period_mode, period_from, period_to').single();
      
      if (error) throw error;
      
      const updated = savedExport as SheetExport;
      setExports(current => editingExportId ? current.map(item => item.id === editingExportId ? updated : item) : [...current, updated]);
      setEditingExportId(null);
      setSettingsDialogOpen(false);
      
      toast({
        title: editingExportId ? 'Экспорт обновлён' : 'Экспорт добавлен',
        description: 'Настройка сохранена отдельно от остальных экспортов',
      });
    } catch (error) {
      console.error('Error saving settings:', error);
      toast({
        title: 'Ошибка сохранения',
        description: error instanceof Error ? error.message : 'Неизвестная ошибка',
        variant: 'destructive',
      });
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleExport = async (target?: SheetExport) => {
    if (!target?.id) {
      openExportSettings('transactions');
      return false;
    }
    
    const exportId = target?.id || 'legacy-transactions';
    setExportingIds(current => new Set(current).add(exportId));
    try {
      const result = await syncAllConfiguredGoogleSheetExports(
        transactions,
        expenseCategories,
        getAllTransactions,
        undefined,
        [target.id],
      );
      if (result.failed > 0) throw new Error(result.errors.join('; '));
      return result.completed === 1;
    } finally {
      setExportingIds(current => {
        const next = new Set(current);
        next.delete(exportId);
        return next;
      });
    }
  };

  const handleSync = async (target?: SheetExport) => {
    if (!target?.id) {
      openExportSettings('transactions');
      return;
    }

    toast({
      title: 'Синхронизация',
      description: 'Начинаем синхронизацию с Google Sheets...',
    });

      // Export transaction data. Import is deliberately not run here because
      // the export endpoint is a one-way Google Sheets integration.
    const exportSuccess = await handleExport(target);
    if (exportSuccess) {
      toast({
        title: 'Синхронизация завершена',
        description: 'Синхронизированы все имеющиеся транзакции',
      });
    }
  };

  const extractSpreadsheetId = (input: string): string => {
    // Try to extract ID from URL
    const urlMatch = input.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (urlMatch) {
      return urlMatch[1];
    }
    // Return as-is if it looks like an ID
    return input.trim();
  };

  const openExportSettings = (type: 'transactions' | 'pdf', target?: SheetExport) => {
    setExportType(target?.export_type || type);
    setEditingExportId(target?.id || null);
    setPeriodMode(target?.period_mode || 'day');
    setPeriodFrom(target?.period_from || '');
    setPeriodTo(target?.period_to || '');
    const [name = '', configuredRange = DEFAULT_SHEET_RANGE] = (target?.sheet_range || DEFAULT_SHEET_RANGE).match(/^'?([^'!]+)'?!(.+)$/)?.slice(1) || ['', target?.sheet_range || DEFAULT_SHEET_RANGE];
    if (target?.export_type === 'pdf') {
      setTempArchivedPdfSpreadsheetId(target.spreadsheet_id);
      setTempArchivedPdfSheetName(name);
      setTempArchivedPdfSheetRange(configuredRange);
    } else if (target) {
      setTempSpreadsheetId(target.spreadsheet_id);
      setTempSheetName(name);
      setTempSheetRange(configuredRange);
    } else {
      setTempSpreadsheetId(''); setTempSheetName(''); setTempSheetRange(DEFAULT_SHEET_RANGE);
      setTempArchivedPdfSpreadsheetId(''); setTempArchivedPdfSheetName(''); setTempArchivedPdfSheetRange(DEFAULT_SHEET_RANGE);
    }
    setSettingsDialogOpen(true);
  };

  const openSpreadsheet = (id: string) => {
    if (id) window.open(`https://docs.google.com/spreadsheets/d/${id}`, '_blank', 'noopener,noreferrer');
  };

  const deleteExport = async (target: SheetExport) => {
    if (!user) return;
    const { error } = await supabase.from('google_sheet_exports' as any).delete().eq('id', target.id).eq('user_id', user.id);
    if (error) {
      toast({ title: 'Ошибка удаления', description: error.message, variant: 'destructive' });
      return;
    }
    setExports(current => current.filter(item => item.id !== target.id));
    toast({ title: 'Экспорт удалён' });
  };

  const syncArchivedPdfExports = async (target?: SheetExport) => {
    if (!user || !(target?.spreadsheet_id || archivedPdfSpreadsheetId)) {
      openExportSettings('pdf');
      return;
    }

    const exportId = target?.id || 'legacy-pdf';
    setExportingIds(current => new Set(current).add(exportId));
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Пожалуйста, войдите в систему повторно');
      if (!target?.id) throw new Error('Экспорт не настроен');
      const archived = await loadArchivedNotificationsForSync(user.id);
      const result = await syncAllConfiguredGoogleSheetExports(
        transactions, expenseCategories, getAllTransactions, undefined, [target.id], undefined, session, { notifications: archived },
      );
      if (result.failed) throw new Error(result.errors.join('; '));
      const item = result.items?.[0];
      toast({ title: item?.status === 'skipped' ? 'PDF-экспорт пропущен' : 'Синхронизация PDF завершена', description: item?.details[1] });
    } catch (error) {
      console.error('Archived PDF export error:', error);
      toast({
        title: 'Ошибка синхронизации PDF',
        description: error instanceof Error ? error.message : 'Неизвестная ошибка',
        variant: 'destructive',
      });
    } finally {
      setExportingIds(current => {
        const next = new Set(current);
        next.delete(exportId);
        return next;
      });
    }
  };

  if (isLoadingSettings) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <RefreshCw className="w-4 h-4 animate-spin" />
          <span className="text-sm text-muted-foreground">Загрузка настроек...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h4 className="font-semibold text-lg">Google Sheets</h4>
          <p className="text-sm text-muted-foreground">
            {spreadsheetId 
              ? 'Синхронизация с вашей таблицей'
              : 'Настройте вашу Google таблицу'
            }
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Dialog open={settingsDialogOpen} onOpenChange={setSettingsDialogOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Настроить экспорт</DialogTitle>
                <DialogDescription>
                  Выберите данные для экспорта и укажите отдельную Google Таблицу
                </DialogDescription>
              </DialogHeader>
              
              <div className="space-y-4 py-4">
                <div className="space-y-2"><Label>Тип экспорта</Label><Select value={exportType} onValueChange={(value) => setExportType(value as 'transactions' | 'pdf')}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="transactions">Экспорт транзакций</SelectItem><SelectItem value="pdf">Экспорт данных PDF</SelectItem></SelectContent></Select></div>
                <div className="space-y-2">
                  <Label>Период экспорта</Label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={periodMode || 'day'} onValueChange={(value) => { setPeriodMode(value as SheetExport['period_mode']); setPeriodFrom(''); setPeriodTo(''); }}>
                      <SelectTrigger className="w-[130px]"><SelectValue /></SelectTrigger>
                      <SelectContent><SelectItem value="day">День</SelectItem><SelectItem value="week">Неделя</SelectItem><SelectItem value="month">Месяц</SelectItem><SelectItem value="year">Год</SelectItem></SelectContent>
                    </Select>
                    <Input className="w-[175px]" type={periodMode === 'year' ? 'number' : periodMode === 'month' ? 'month' : periodMode === 'week' ? 'week' : 'date'} placeholder="С какой даты" value={periodFrom} onChange={(e) => setPeriodFrom(e.target.value)} />
                    <span className="text-sm text-muted-foreground">—</span>
                    <Input className="w-[175px]" type={periodMode === 'year' ? 'number' : periodMode === 'month' ? 'month' : periodMode === 'week' ? 'week' : 'date'} placeholder="По какую дату" value={periodTo} onChange={(e) => setPeriodTo(e.target.value)} />
                  </div>
                  <p className="text-xs text-muted-foreground">Оставьте одно или оба поля пустыми для экспорта только «с», только «до» или без ограничения.</p>
                </div>
                {exportType === 'transactions' && (<div className="border rounded-lg p-3 space-y-3">
                  <div className="flex items-center gap-2"><Table2 className="w-4 h-4 text-primary" /><p className="text-sm font-semibold">Экспорт транзакций</p></div>
                  <div className="space-y-2">
                  <Label htmlFor="spreadsheet-id">ID таблицы или ссылка</Label>
                  <Input
                    id="spreadsheet-id"
                    placeholder="https://docs.google.com/spreadsheets/d/... или просто ID"
                    value={tempSpreadsheetId}
                    onChange={(e) => setTempSpreadsheetId(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    Вставьте ссылку на таблицу или только ID
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="sheet-name">Название листа</Label>
                  <Input
                    id="sheet-name"
                    placeholder="Лист1 (оставьте пустым — будет выбран первый лист)"
                    value={tempSheetName}
                    onChange={(e) => setTempSheetName(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    Название вкладки внизу таблицы, например: Data app, Sheet1
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="sheet-range">Диапазон листа</Label>
                  <Input id="sheet-range" placeholder="A:Z" value={tempSheetRange} onChange={(e) => setTempSheetRange(e.target.value)} />
                  <p className="text-xs text-muted-foreground">Диапазон колонок, например: A:Z. Чтобы пропустить столбцы, укажите несколько диапазонов через «;»: B:F;I:Z.</p>
                </div>
                </div>)}

                {exportType === 'pdf' && (<div className="border rounded-lg p-3 space-y-3">
                  <div className="flex items-center gap-2"><FileDown className="w-4 h-4 text-amber-500" /><p className="text-sm font-semibold">Экспорт данных PDF</p></div>
                  <p className="text-xs text-muted-foreground">Это отдельное подключение: архив PDF не изменяет лист транзакций.</p>
                  <div className="space-y-2"><Label htmlFor="pdf-spreadsheet-id">ID таблицы или ссылка</Label><Input id="pdf-spreadsheet-id" placeholder="https://docs.google.com/spreadsheets/d/... или ID" value={tempArchivedPdfSpreadsheetId} onChange={(e) => setTempArchivedPdfSpreadsheetId(e.target.value)} /></div>
                  <div className="space-y-2"><Label htmlFor="pdf-sheet-name">Название листа</Label><Input id="pdf-sheet-name" placeholder="Архив PDF" value={tempArchivedPdfSheetName} onChange={(e) => setTempArchivedPdfSheetName(e.target.value)} /></div>
                  <div className="space-y-2"><Label htmlFor="pdf-sheet-range">Диапазон листа</Label><Input id="pdf-sheet-range" placeholder="A:Z" value={tempArchivedPdfSheetRange} onChange={(e) => setTempArchivedPdfSheetRange(e.target.value)} /><p className="text-xs text-muted-foreground">По умолчанию A:Z. Можно пропустить столбцы: B:F;I:Z — экспорт продолжится с I, а G:H не будут изменены. Колонки: дата · доход · отдел · расход. «Na podstawie» будет примечанием к расходу.</p></div>
                </div>)}

                <div className="bg-muted/50 p-3 rounded-lg space-y-2">
                  <p className="text-sm font-medium">Как настроить:</p>
                  <ol className="text-xs text-muted-foreground list-decimal list-inside space-y-1">
                    <li>Создайте новую Google таблицу</li>
                    <li>Откройте доступ для сервисного аккаунта</li>
                    <li>Скопируйте ссылку или ID таблицы</li>
                    <li>Вставьте сюда и сохраните</li>
                  </ol>
                </div>
                
                <Button 
                  onClick={saveSettings} 
                  disabled={isSavingSettings}
                  className="w-full"
                >
                  {isSavingSettings ? (
                    <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                  ) : (
                    <Save className="w-4 h-4 mr-2" />
                  )}
                  Сохранить настройки
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      <div className="space-y-2">
        {exports.map(target => <div key={target.id} className="w-full flex items-center gap-3 rounded-lg border bg-muted/30 px-3 py-3 text-left">
          {target.export_type === 'pdf' ? <FileDown className="h-4 w-4 text-amber-500" /> : <Table2 className="h-4 w-4 text-primary" />}
          <div className="min-w-0 flex-1"><p className="text-sm font-medium">{target.export_type === 'pdf' ? 'Экспорт данных PDF' : 'Экспорт транзакций'}</p><p className="text-xs text-muted-foreground truncate">Таблица: {target.spreadsheet_id.slice(0, 12)}… · {target.sheet_range}</p></div>
          <div className="flex items-center gap-1"><Button variant="ghost" size="icon" onClick={() => target.export_type === 'pdf' ? syncArchivedPdfExports(target) : handleSync(target)} disabled={exportingIds.has(target.id)} title="Синхронизация"><RefreshCw className={`h-4 w-4 ${exportingIds.has(target.id) ? 'animate-spin' : ''}`} /></Button><Button variant="ghost" size="icon" onClick={() => openSpreadsheet(target.spreadsheet_id)} title="Открыть таблицу"><ExternalLink className="h-4 w-4" /></Button><Button variant="ghost" size="icon" onClick={() => openExportSettings(target.export_type, target)} title="Изменить"><Settings className="h-4 w-4" /></Button><Button variant="ghost" size="icon" className="text-destructive hover:text-destructive" onClick={() => deleteExport(target)} title="Удалить"><Trash2 className="h-4 w-4" /></Button></div>
        </div>)}
        <Button variant="outline" className="w-full gap-2" onClick={() => openExportSettings('transactions')}><Plus className="h-4 w-4" />Добавить экспорт</Button>
      </div>
      
    </div>
  );
};
