import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { pdfYearLayouts } from "./pdfYearLayout.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

type GoogleSheet = { properties?: { title?: string; sheetId?: number; gridProperties?: { rowCount?: number; columnCount?: number } } };

type SheetCurrency = { amount: number; currency: string };

const parseSheetCurrency = (raw: unknown): SheetCurrency | null => {
  const match = String(raw ?? "").trim().match(/^(-?[\d\s]+(?:[.,]\d+)?)\s*([^\s]+)?$/);
  if (!match) return null;
  const amount = Number(match[1].replace(/\s/g, "").replace(",", "."));
  if (!Number.isFinite(amount)) return null;
  return { amount, currency: String(match[2] || "").trim().toUpperCase() };
};

const preferredCurrencyOrder = ["PLN", "USD", "EUR"];
const normaliseCurrency = (currency: string) => {
  const value = currency.trim().toUpperCase();
  if (value === "ZŁ" || value === "ZL") return "PLN";
  if (value === "$") return "USD";
  if (value === "€") return "EUR";
  return value;
};

const currencySort = (left: string, right: string) => {
  const leftIndex = preferredCurrencyOrder.indexOf(left);
  const rightIndex = preferredCurrencyOrder.indexOf(right);
  if (leftIndex !== -1 || rightIndex !== -1) return (leftIndex === -1 ? Infinity : leftIndex) - (rightIndex === -1 ? Infinity : rightIndex);
  return left.localeCompare(right);
};

// Accept exports produced by a cached older browser too.  Such versions put
// every foreign-currency expense into a department column and had no dedicated
// expense columns.  Rebuild the table here, at the final write boundary.
const applyCurrencyColumns = (rawValues: unknown) => {
  if (!Array.isArray(rawValues) || rawValues.length === 0 || !Array.isArray(rawValues[0])) return rawValues;
  const input = rawValues as unknown[][];
  const inputHeaders = input[0].map(value => String(value ?? "").trim());
  const width = Math.max(...input.map(row => row.length), 0);
  // A previous browser build already sends the five generated columns but may
  // omit their names. Keep those columns intact; completeTransactionHeaders
  // below restores the missing labels.
  if (width >= 5) return rawValues;
  // The current transaction layout deliberately has income and expense for
  // every currency plus two monthly-total columns. It must stay untouched;
  // this converter only exists for cached clients using the older layout.
  if (inputHeaders.includes("Доход PLN") && inputHeaders.includes("Расходы PLN")
    && inputHeaders.some(header => header.startsWith("За месяц · Доход PLN"))
    && inputHeaders.some(header => header.startsWith("За месяц · Расходы PLN"))) return rawValues;
  const incomeColumns = new Map<number, string | null>();
  const expenseColumns = new Map<number, string>();
  const currencies = new Set<string>();

  inputHeaders.forEach((header, index) => {
    const income = header.match(/^(?:доход(?:ы)?|income)\s*(.*)$/i);
    const expense = header.match(/^(?:расход(?:ы)?|expenses?)\s+(.+)$/i);
    if (income) {
      const currency = normaliseCurrency(income[1]);
      incomeColumns.set(index, currency || null);
      if (currency) currencies.add(currency);
    }
    if (expense) {
      const currency = normaliseCurrency(expense[1]);
      if (currency && currency !== "PLN") {
        expenseColumns.set(index, currency);
        currencies.add(currency);
      }
    }
  });

  // No currency columns means this is not a transactions-export table.
  if (incomeColumns.size === 0) return rawValues;

  input.slice(1).forEach(row => {
    incomeColumns.forEach((currency, index) => {
      const parsed = parseSheetCurrency(row[index]);
      if (parsed) currencies.add(currency || normaliseCurrency(parsed.currency));
    });
    inputHeaders.forEach((_, index) => {
      if (incomeColumns.has(index) || expenseColumns.has(index)) return;
      const parsed = parseSheetCurrency(row[index]);
      if (parsed && normaliseCurrency(parsed.currency) !== "PLN") currencies.add(normaliseCurrency(parsed.currency));
    });
  });

  const orderedCurrencies = [...currencies].filter(Boolean).sort(currencySort);
  if (!orderedCurrencies.includes("PLN")) orderedCurrencies.unshift("PLN");
  const currencyHeaders = orderedCurrencies.flatMap(currency => [`Доход ${currency}`, `Расходы ${currency}`]);
  const currencyColumn = new Map<string, number>();
  currencyHeaders.forEach((header, index) => currencyColumn.set(header, index + 1));
  const legacyExpenseIndexes = inputHeaders
    .map((_, index) => index)
    .filter(index => index !== 0 && !incomeColumns.has(index) && !expenseColumns.has(index));

  const rows = input.slice(1).map(row => {
    const result = new Array(1 + currencyHeaders.length).fill("");
    result[0] = row[0] ?? "";
    incomeColumns.forEach((declaredCurrency, index) => {
      if (!row[index]) return;
      const parsed = parseSheetCurrency(row[index]);
      const currency = declaredCurrency || normaliseCurrency(parsed?.currency || "");
      const target = currencyColumn.get(`Доход ${currency}`);
      if (target !== undefined) result[target] = row[index];
    });
    expenseColumns.forEach((currency, index) => {
      const target = currencyColumn.get(`Расходы ${currency}`);
      if (target !== undefined && row[index]) result[target] = row[index];
    });
    legacyExpenseIndexes.forEach(sourceIndex => {
      if (!row[sourceIndex]) return;
      const parsed = parseSheetCurrency(row[sourceIndex]);
      const currency = normaliseCurrency(parsed?.currency || "PLN");
      const expenseColumn = currencyColumn.get(`Расходы ${currency}`);
      if (expenseColumn !== undefined) result[expenseColumn] = row[sourceIndex];
    });
    return result;
  });

  return [["Дата", ...currencyHeaders], ...rows];
};

// Older installed PWA versions can send a table whose data rows already use
// expense and monthly-total columns, while its first row still contains only
// "Дата" and "Доход PLN". Complete that header from the occupied columns so
// the sheet remains readable until every client has refreshed.
const completeTransactionHeaders = (rawValues: unknown) => {
  if (!Array.isArray(rawValues) || rawValues.length === 0 || !Array.isArray(rawValues[0])) return rawValues;
  const rows = rawValues as unknown[][];
  const width = Math.max(...rows.map(row => row.length), 0);
  const current = rows[0].map(value => String(value ?? "").trim());
  if (width < 5 || current.some(header => header.startsWith("За месяц ·"))) return rawValues;
  const header = [...current];
  if (!header[0]) header[0] = "Дата";
  if (!header[1]) header[1] = "Доход PLN";
  if (!header[2]) header[2] = "Расходы PLN";
  if (!header[3]) header[3] = "За месяц · Доход PLN";
  if (!header[4]) header[4] = "За месяц · Расходы PLN";
  return [header, ...rows.slice(1)];
};

// Google Sheets receives actual numbers; the pattern selects its native
// currency renderer instead of putting a currency code into cell text.
const currencyPattern = (currency: string) => ({
  PLN: '#,##0.00 [$zł-pl-PL]',
  USD: '[$$-en-US]#,##0.00',
  EUR: '[$€-x-euro2] #,##0.00',
  UAH: '[$₴-uk-UA] #,##0.00',
}[currency] || '#,##0.00');

const configuredSheet = (metadata: { sheets?: GoogleSheet[] }, range: string) => {
  const requestedName = (range.match(/^'?([^'!]+)'?!/) || [])[1];
  // A range without a tab name deliberately targets the first tab, matching
  // Google Sheets' A1 notation.  A named tab must exist: silently falling
  // back to another tab can overwrite unrelated data.
  return requestedName
    ? (metadata.sheets || []).find((item) => item.properties?.title === requestedName)
    : metadata.sheets?.[0];
};

const columnIndex = (column: string) => [...column.toUpperCase()].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1;

const columnLetter = (index: number) => {
  let value = index + 1;
  let result = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
};

// A saved range such as "Лист31!B:Z" is a starting position, not a hard
// schema limit: transaction exports add department and currency columns.
// Expand the end column before writing so a new column (AA, AB, ...) cannot
// make the whole top-level synchronization fail.
const expandRangeColumns = (range: string, columnCount: number) =>
  range.replace(/([A-Z]+):([A-Z]+)$/i, (_match, startColumn: string) => {
    const startIndex = columnIndex(startColumn);
    return `${startColumn}:${columnLetter(startIndex + Math.max(columnCount, 1) - 1)}`;
  });

type RangePart = { range: string; startColumnIndex: number; columnCount: number; valueOffset: number };

// A semicolon separates destination column blocks.  For example, B:F;I:Z
// writes the first five exported fields into B:F and continues at I, leaving
// G:H completely untouched.  Google Sheets' A1 API accepts one range per
// request, so the table is split here instead of filling the skipped columns
// with empty values.
const splitRangeParts = (range: string, dataWidth: number): RangePart[] => {
  const prefixMatch = range.match(/^(.*!)(.+)$/);
  const prefix = prefixMatch?.[1] || "";
  const rawParts = (prefixMatch?.[2] || range).split(";").map(part => part.trim()).filter(Boolean);
  if (rawParts.length === 0) return [];

  let valueOffset = 0;
  return rawParts.flatMap((raw, partIndex) => {
    const match = raw.match(/^([A-Z]+)(\d+)?(?::([A-Z]+)?(\d+)?)?$/i);
    if (!match) return [];
    const start = match[1].toUpperCase();
    const startColumnIndex = columnIndex(start);
    const originalEnd = (match[3] || start).toUpperCase();
    const originalWidth = columnIndex(originalEnd) - startColumnIndex + 1;
    // Keep the existing flexible export behaviour: if new categories make the
    // table wider than the configured blocks, extend only the final block.
    const remaining = Math.max(dataWidth - valueOffset, 0);
    const columnCount = partIndex === rawParts.length - 1
      ? Math.max(originalWidth, remaining)
      : originalWidth;
    const end = columnLetter(startColumnIndex + columnCount - 1);
    const startRow = match[2] || "";
    const endRow = match[4] || "";
    const partRange = `${prefix}${start}${startRow}:${end}${endRow}`;
    const result = { range: partRange, startColumnIndex, columnCount, valueOffset };
    valueOffset += columnCount;
    return [result];
  });
};

const valuesForRangePart = (values: unknown[][], part: RangePart) =>
  values.map(row => row.slice(part.valueOffset, part.valueOffset + part.columnCount));

const rangeBounds = (sheetId: number, range: string, sheet: GoogleSheet) => {
  const a1 = range.includes("!") ? range.slice(range.indexOf("!") + 1) : range;
  const match = a1.match(/^([A-Z]+)(\d+)?(?::([A-Z]+)?(\d+)?)?$/i);
  const maxRows = Math.max(Number(sheet.properties?.gridProperties?.rowCount || 0), 1000);
  const maxColumns = Math.max(Number(sheet.properties?.gridProperties?.columnCount || 0), 1);
  if (!match) return { sheetId, startRowIndex: 0, endRowIndex: maxRows, startColumnIndex: 0, endColumnIndex: maxColumns };
  const startColumnIndex = columnIndex(match[1]);
  const endColumnIndex = match[3] ? columnIndex(match[3]) + 1 : startColumnIndex + 1;
  return {
    sheetId,
    startRowIndex: match[2] ? Number(match[2]) - 1 : 0,
    endRowIndex: match[4] ? Number(match[4]) : maxRows,
    startColumnIndex,
    endColumnIndex,
  };
};

const textValue = (value: unknown) => String(value ?? "").trim();
const dateValue = (value: unknown) => {
  const text = textValue(value);
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return text;
  const european = text.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  return european ? `${european[3]}-${european[2]}-${european[1]}` : "";
};
const numericValue = (value: unknown) => {
  const text = textValue(value).replace(/[\s ]/g, "").replace(",", ".").replace(/[^\d.-]/g, "");
  return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
};
const sameCellValue = (existing: unknown, next: unknown) => {
  if (textValue(existing) === textValue(next)) return true;
  const existingDate = dateValue(existing);
  const nextDate = dateValue(next);
  if (existingDate && nextDate) return existingDate === nextDate;
  const existingNumber = numericValue(existing);
  const nextNumber = numericValue(next);
  return existingNumber !== null && nextNumber !== null && Math.abs(existingNumber - nextNumber) < 0.000001;
};

type ProtectedWrite = { blocked: Set<string> };

const isPurple = (color?: { red?: number; green?: number; blue?: number }) =>
  Boolean(color) && Math.abs((color?.red ?? 0) - 0.5) < 0.02 && (color?.green ?? 0) < 0.02 && Math.abs((color?.blue ?? 0) - 0.5) < 0.02;

// A user can remove the manual value that caused a conflict.  The conflict
// marker must not remain behind as a misleading purple blank cell.
const clearEmptyPurpleCells = async (
  base: string,
  headers: Record<string, string>,
  sheet: GoogleSheet,
  parts: RangePart[],
) => {
  const ranges = parts.map(part => `ranges=${encodeURIComponent(part.range)}`).join("&");
  const fields = "sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue,userEnteredFormat.backgroundColor))))";
  const response = await fetch(`${base}?includeGridData=true&${ranges}&fields=${encodeURIComponent(fields)}`, { headers });
  if (!response.ok) throw new Error("Google Sheets conflict marker check failed");
  const data = await response.json() as { sheets?: Array<{ properties?: { sheetId?: number }; data?: Array<{ startRow?: number; startColumn?: number; rowData?: Array<{ values?: Array<{ userEnteredValue?: unknown; userEnteredFormat?: { backgroundColor?: { red?: number; green?: number; blue?: number } } }> }> }> }> };
  const grid = data.sheets?.find(item => item.properties?.sheetId === sheet.properties?.sheetId)?.data || [];
  const requests: unknown[] = [];
  grid.forEach(block => block.rowData?.forEach((row, rowOffset) => row.values?.forEach((cell, columnOffset) => {
    if (cell.userEnteredValue || !isPurple(cell.userEnteredFormat?.backgroundColor)) return;
    const startRowIndex = (block.startRow || 0) + rowOffset;
    const startColumnIndex = (block.startColumn || 0) + columnOffset;
    requests.push({ repeatCell: {
      range: { sheetId: sheet.properties?.sheetId, startRowIndex, endRowIndex: startRowIndex + 1, startColumnIndex, endColumnIndex: startColumnIndex + 1 },
      cell: { userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 }, textFormat: { foregroundColor: { red: 0, green: 0, blue: 0 } } } },
      fields: "userEnteredFormat(backgroundColor,textFormat.foregroundColor)",
    } });
  })));
  if (!requests.length) return;
  const update = await fetch(`${base}:batchUpdate`, { method: "POST", headers, body: JSON.stringify({ requests }) });
  if (!update.ok) throw new Error("Google Sheets conflict marker cleanup failed");
};

// Never overwrite a non-empty cell that differs from the export.  This lets a
// spreadsheet remain a working document: manual entries stay intact and are
// made obvious with a purple background.
const writeIntoEmptyCells = async (
  base: string,
  headers: Record<string, string>,
  sheet: GoogleSheet,
  parts: RangePart[],
  table: unknown[][],
  rejectConflicts = false,
): Promise<ProtectedWrite> => {
  await clearEmptyPurpleCells(base, headers, sheet, parts);
  const ranges = parts.map(part => `ranges=${encodeURIComponent(part.range)}`).join("&");
  const read = await fetch(`${base}/values:batchGet?${ranges}&valueRenderOption=FORMATTED_VALUE`, { headers });
  if (!read.ok) throw new Error("Google Sheets read failed before protected export");
  const current = await read.json() as { valueRanges?: Array<{ values?: unknown[][] }> };
  const writes: Array<{ range: string; values: unknown[][] }> = [];
  const conflicts: Array<{ row: number; column: number }> = [];

  parts.forEach((part, partIndex) => {
    const existingRows = current.valueRanges?.[partIndex]?.values || [];
    const partValues = valuesForRangePart(table, part);
    const bounds = rangeBounds(Number(sheet.properties?.sheetId), part.range, sheet);
    const prefix = part.range.includes("!") ? part.range.slice(0, part.range.indexOf("!") + 1) : "";
    partValues.forEach((row, rowOffset) => row.forEach((next, columnOffset) => {
      if (textValue(next) === "") return;
      const existing = existingRows[rowOffset]?.[columnOffset];
      const rowIndex = bounds.startRowIndex + rowOffset;
      const columnIndex = part.startColumnIndex + columnOffset;
      if (textValue(existing) === "" || sameCellValue(existing, next)) {
        if (textValue(existing) === "") writes.push({ range: `${prefix}${columnLetter(columnIndex)}${rowIndex + 1}`, values: [[next]] });
        return;
      }
      conflicts.push({ row: rowIndex, column: columnIndex });
    }));
    if (rejectConflicts) {
      // Old rows and removed departments must not remain beside a shorter new
      // export: they would silently look like extra transactions. Preserve
      // them and report a conflict instead of deleting the user's cells.
      existingRows.forEach((row, rowOffset) => row.forEach((existing, columnOffset) => {
        if (textValue(existing) === '' || textValue(partValues[rowOffset]?.[columnOffset]) !== '') return;
        conflicts.push({ row: bounds.startRowIndex + rowOffset, column: part.startColumnIndex + columnOffset });
      }));
    }
  });

  if (rejectConflicts && conflicts.length > 0) {
    throw new Error(`PDF-экспорт остановлен: в диапазоне таблицы обнаружены несовпадающие заполненные ячейки (${conflicts.length}). Выберите пустой лист или диапазон, чтобы не смешать старые и новые данные.`);
  }

  for (let index = 0; index < writes.length; index += 500) {
    const response = await fetch(`${base}/values:batchUpdate`, {
      method: "POST", headers,
      body: JSON.stringify({ valueInputOption: "USER_ENTERED", data: writes.slice(index, index + 500) }),
    });
    if (!response.ok) throw new Error("Google Sheets protected write failed");
  }
  if (conflicts.length) {
    const response = await fetch(`${base}:batchUpdate`, {
      method: "POST", headers,
      body: JSON.stringify({ requests: conflicts.map(cell => ({ repeatCell: {
        range: { sheetId: sheet.properties?.sheetId, startRowIndex: cell.row, endRowIndex: cell.row + 1, startColumnIndex: cell.column, endColumnIndex: cell.column + 1 },
        cell: { userEnteredFormat: { backgroundColor: { red: 0.5, green: 0, blue: 0.5 }, textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 } } } },
        fields: "userEnteredFormat(backgroundColor,textFormat.foregroundColor)",
      } })) }),
    });
    if (!response.ok) throw new Error("Google Sheets conflict highlighting failed");
  }
  return { blocked: new Set(conflicts.map(cell => `${cell.row}:${cell.column}`)) };
};

const applyTransactionExportFormatting = async (
  base: string,
  headers: Record<string, string>,
  sheet: GoogleSheet,
  parts: RangePart[],
  table: unknown[][],
) => {
  const sheetId = Number(sheet.properties?.sheetId);
  const headerRow = (table[0] || []).map(value => String(value ?? ""));
  const physicalColumn = (logicalColumn: number) => {
    const part = parts.find(candidate => logicalColumn >= candidate.valueOffset && logicalColumn < candidate.valueOffset + candidate.columnCount);
    return part ? part.startColumnIndex + logicalColumn - part.valueOffset : -1;
  };
  const bounds = rangeBounds(sheetId, parts[0].range, sheet);
  const startRow = bounds.startRowIndex;
  const endRow = startRow + table.length;
  const income = { red: 0.87, green: 0.96, blue: 0.87 };
  const expense = { red: 1, green: 0.88, blue: 0.88 };
  const monthly = { red: 0.79, green: 0.87, blue: 0.98 };
  const requests: unknown[] = [];

  headerRow.forEach((header, logicalColumn) => {
    const match = header.match(/(?:За месяц · )?(Доход|Расходы)\s+(.+)$/);
    const column = physicalColumn(logicalColumn);
    if (!match || column < 0) return;
    const isIncome = match[1] === "Доход";
    requests.push({ repeatCell: {
      range: { sheetId, startRowIndex: startRow + 1, endRowIndex: endRow, startColumnIndex: column, endColumnIndex: column + 1 },
      cell: { userEnteredFormat: { backgroundColor: isIncome ? income : expense, numberFormat: { type: "CURRENCY", pattern: currencyPattern(match[2]) } } },
      fields: "userEnteredFormat.backgroundColor,userEnteredFormat.numberFormat",
    } });
  });

  table.slice(1).forEach((row, offset) => {
    if (!String(row[0] ?? "").startsWith("За месяц:")) return;
    requests.push({ repeatCell: {
      range: { sheetId, startRowIndex: startRow + offset + 1, endRowIndex: startRow + offset + 2, startColumnIndex: bounds.startColumnIndex, endColumnIndex: bounds.startColumnIndex + Math.max(...table.map(item => item.length), 1) },
      cell: { userEnteredFormat: { backgroundColor: monthly, textFormat: { bold: true } } },
      fields: "userEnteredFormat.backgroundColor,userEnteredFormat.textFormat.bold",
    } });
    headerRow.forEach((header, logicalColumn) => {
      const column = physicalColumn(logicalColumn);
      if (column < 0) return;
      if (header.startsWith("За месяц · Доход ") || header.startsWith("За месяц · Расходы ")) {
        requests.push({ repeatCell: {
          range: { sheetId, startRowIndex: startRow + offset + 1, endRowIndex: startRow + offset + 2, startColumnIndex: column, endColumnIndex: column + 1 },
          cell: { userEnteredFormat: { backgroundColor: header.startsWith("За месяц · Доход ") ? income : expense } },
          fields: "userEnteredFormat.backgroundColor",
        } });
      }
    });
  });
  if (!requests.length) return;
  const response = await fetch(`${base}:batchUpdate`, { method: "POST", headers, body: JSON.stringify({ requests }) });
  if (!response.ok) throw new Error("Google Sheets transaction formatting failed");
};

// Header names describe the generated export schema and must be updated even
// when a sheet previously contained a blank or cached header row.
const writeTransactionHeaders = async (
  base: string,
  headers: Record<string, string>,
  parts: RangePart[],
  table: unknown[][],
) => {
  const headerRow = table[0] || [];
  const hasCompleteSchema = headerRow.includes("Расходы PLN")
    && headerRow.some(value => String(value).startsWith("За месяц · Доход PLN"))
    && headerRow.some(value => String(value).startsWith("За месяц · Расходы PLN"));
  const canonicalPlnHeaders = ["Дата", "Доход PLN", "Расходы PLN", "За месяц · Доход PLN", "За месяц · Расходы PLN"];
  const headersToWrite = hasCompleteSchema ? headerRow : canonicalPlnHeaders;
  const writes = parts.map(part => ({
    range: `${part.range.includes("!") ? part.range.slice(0, part.range.indexOf("!") + 1) : ""}${columnLetter(part.startColumnIndex)}${rangeBounds(0, part.range, { properties: {} }).startRowIndex + 1}`,
    values: [headersToWrite.slice(part.valueOffset, part.valueOffset + part.columnCount)],
  }));
  const response = await fetch(`${base}/values:batchUpdate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ valueInputOption: "USER_ENTERED", data: writes }),
  });
  if (!response.ok) throw new Error("Google Sheets header write failed");
};

// Transaction export is a generated view, so it is rebuilt inside its exact
// configured range on every sync. This prevents old sort orders or columns
// from overlapping new data after transactions are added or changed.
const resetTransactionExport = async (
  base: string,
  headers: Record<string, string>,
  parts: RangePart[],
) => {
  const clear = await fetch(`${base}/values:batchClear`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ranges: parts.map(part => part.range) }),
  });
  if (!clear.ok) throw new Error("Google Sheets transaction export cleanup failed");
};

async function googleToken() {
  const credentials = JSON.parse(Deno.env.get("GOOGLE_SHEETS_CREDENTIALS") || "{}");
  if (!credentials.client_email || !credentials.private_key) throw new Error("Google Sheets credentials are not configured");
  const encode = (value: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: credentials.client_email, scope: "https://www.googleapis.com/auth/spreadsheets", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const pem = credentials.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  const jwt = `${input}.${btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
  const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}` });
  const data = await response.json();
  if (!data.access_token) throw new Error(data.error_description || data.error || "Google authorization failed");
  return data.access_token as string;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  try {
    const body = await req.json();
    const token = String(body.accessToken || "");
    if (!token) return json({ error: "Unauthorized" }, 401);
    const supabase = createClient(Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_ANON_KEY") || "", { global: { headers: { Authorization: `Bearer ${token}` } } });
    const { data: auth, error: authError } = await supabase.auth.getUser(token);
    if (authError || !auth.user) return json({ error: "Unauthorized" }, 401);
    const archive = body.action === "archive_pdf_export";
    const expectedExportType = archive ? "pdf" : "transactions";
    const requestedExportId = String(body.exportId || "");
    let spreadsheetId = "";
    let savedRange = "";
    if (requestedExportId) {
      const { data: exportTarget, error } = await supabase
        .from("google_sheet_exports")
        .select("spreadsheet_id, sheet_range, export_type")
        .eq("id", requestedExportId)
        .eq("user_id", auth.user.id)
        .maybeSingle();
      if (error || !exportTarget || exportTarget.export_type !== expectedExportType) return json({ error: "Google Sheets export was not found" }, 404);
      spreadsheetId = String(exportTarget.spreadsheet_id || "");
      savedRange = String(exportTarget.sheet_range || "");
    } else {
      // Backward-compatible fallback for the original two profile settings.
      const { data: profile, error: profileError } = await supabase.from("profiles").select("spreadsheet_id, sheet_range, archived_pdf_spreadsheet_id, archived_pdf_sheet_range").eq("user_id", auth.user.id).maybeSingle();
      if (profileError || !profile) return json({ error: "Google Sheets settings not found" }, 400);
      spreadsheetId = String(archive ? profile.archived_pdf_spreadsheet_id || "" : profile.spreadsheet_id || "");
      savedRange = String(archive ? profile.archived_pdf_sheet_range || "" : profile.sheet_range || "");
    }
    // Both export types honour the exact range configured for that export.
    const range = savedRange;
    if (!spreadsheetId || !range) return json({ error: "Configure the export sheet first" }, 400);
    const accessToken = await googleToken();
    const base = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;
    const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };
    if (body.action === "write") {
      const values = completeTransactionHeaders(applyCurrencyColumns(body.values || []));
      const metadataResponse = await fetch(`${base}?fields=sheets.properties`, { headers });
      if (!metadataResponse.ok) return json({ error: "Google Sheets metadata failed" }, 500);
      const metadata = await metadataResponse.json();
      const sheet = configuredSheet(metadata, range);
      if (typeof sheet?.properties?.sheetId !== "number") return json({ error: "Google Sheet was not found" }, 500);

      // A transaction export always reserves Date, income, expense and both
      // monthly totals, even when a cached client omitted header names.
      const dataWidth = Math.max(...values.map((row: unknown[]) => row.length), 5);
      const rangeParts = splitRangeParts(range, dataWidth);
      if (!rangeParts.length) return json({ error: "Invalid Google Sheets range" }, 400);
      await resetTransactionExport(base, headers, rangeParts);
      await writeIntoEmptyCells(base, headers, sheet, rangeParts, values);
      await writeTransactionHeaders(base, headers, rangeParts, values);
      await applyTransactionExportFormatting(base, headers, sheet, rangeParts, values);
      return json({ success: true });
    }
    if (archive) {
      const sourceRows: unknown[][] = Array.isArray(body.values) ? body.values : [];
      const currencies = [...new Set([
        "PLN",
        ...sourceRows.flatMap(row => [parseSheetCurrency(row[1])?.currency, parseSheetCurrency(row[3])?.currency])
          .filter((currency): currency is string => Boolean(currency))
          .map(normaliseCurrency),
      ])].sort(currencySort);
      const yearLayouts = pdfYearLayouts(sourceRows);
      const newestDepartments = yearLayouts.values().next().value || [];
      const departmentWidth = Math.max(0, ...[...yearLayouts.values()].map(layout => layout.length));
      const currencyColumns = currencies.flatMap(currency => currency === "PLN"
        ? [{ currency, type: "income" as const, header: `Доход ${currency}` }]
        : [
            { currency, type: "income" as const, header: `Доход ${currency}` },
            { currency, type: "expense" as const, header: `Расходы ${currency}` },
          ]);
      const currencyColumn = new Map(currencyColumns.map((column, index) => [`${column.type}:${column.currency}`, index + 1]));
      const departmentStart = currencyColumns.length + 1;
      const headersRow = ["Дата", ...currencyColumns.map(column => column.header), ...Array.from({ length: departmentWidth }, (_, index) => newestDepartments[index] || '')];
      type ArchiveRow = { cells: Array<string | number>; notes: Array<{ col: number; text: string }>; currencies: Array<{ col: number; currency: string }> };
      type SourceArchiveRow = { date: string; income: SheetCurrency | null; expense: SheetCurrency | null; targetColumn: number; basis: string; issuedTo: string };
      const byMonth = new Map<string, SourceArchiveRow[]>();

      // Only a Dowód wpłaty (income) owns a date in the archive table.
      // Expenses are grouped below the income rows of the same month without a
      // date, so they cannot be mistaken for a payment receipt on that day.
      sourceRows.forEach(row => {
        const date = String(row[0] || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
        const income = parseSheetCurrency(row[1]);
        const expense = parseSheetCurrency(row[3]);
        const departmentIndex = (yearLayouts.get(date.slice(0, 4)) || []).indexOf(String(row[2] || "").trim());
        const incomeCurrency = normaliseCurrency(income?.currency || "");
        const expenseCurrency = normaliseCurrency(expense?.currency || "");
        const targetColumn = income
          ? currencyColumn.get(`income:${incomeCurrency}`) ?? -1
          : expenseCurrency && expenseCurrency !== "PLN"
            ? currencyColumn.get(`expense:${expenseCurrency}`) ?? -1
            : departmentIndex !== -1
              ? departmentStart + departmentIndex
              : -1;
        if (targetColumn === -1) return;
        const parsed = {
          date,
          income,
          expense,
          targetColumn,
          basis: String(row[4] || "").trim(),
          issuedTo: String(row[5] || "").trim(),
        };
        const month = date.slice(0, 7);
        const monthRows = byMonth.get(month) || [];
        monthRows.push(parsed);
        byMonth.set(month, monthRows);
      });

      const archiveRows: ArchiveRow[] = [];
      const monthSeparatorRowIndexes: number[] = [];
      const makeRow = (date = ""): ArchiveRow => ({
        cells: [date, ...new Array(currencyColumns.length + departmentWidth).fill("")],
        notes: [],
        currencies: [],
      });

      let precedingYear = '';
      let precedingDepartments: string[] = [];
      [...byMonth.keys()].sort((left, right) => right.localeCompare(left)).forEach((month, monthIndex) => {
        if (monthIndex > 0) monthSeparatorRowIndexes.push(archiveRows.length + 1);
        const year = month.slice(0, 4);
        const yearDepartments = yearLayouts.get(year) || [];
        if (precedingYear && year !== precedingYear) {
          const yearHeader = makeRow(year);
          for (let index = 0; index < departmentWidth; index++) {
            if ((yearDepartments[index] || '') !== (precedingDepartments[index] || '')) {
              yearHeader.cells[departmentStart + index] = yearDepartments[index] || '—';
            }
          }
          archiveRows.push(yearHeader);
        }
        precedingYear = year;
        precedingDepartments = yearDepartments;
        const monthRows = byMonth.get(month) || [];
        const incomeRows = monthRows.filter(row => Boolean(row.income)).sort((left, right) => right.date.localeCompare(left.date));
        const expenseRows = monthRows.filter(row => !row.income && Boolean(row.expense)).sort((left, right) => right.date.localeCompare(left.date));
        const incomeArchiveRows: ArchiveRow[] = [];
        const expenseArchiveRows: ArchiveRow[] = [];

        // Values with the same receipt date may share a row only if they use
        // different currency columns. A collision repeats that receipt date.
        incomeRows.forEach(row => {
          let archiveRow = incomeArchiveRows.find(candidate => candidate.cells[0] === row.date && !candidate.cells[row.targetColumn]);
          if (!archiveRow) {
            archiveRow = makeRow(row.date);
            incomeArchiveRows.push(archiveRow);
          }
          archiveRow.cells[row.targetColumn] = row.income!.amount;
          archiveRow.currencies.push({ col: row.targetColumn, currency: row.income!.currency });
        });

        // Department expenses are packed into date-free rows for this month.
        expenseRows.forEach(row => {
          let archiveRow = expenseArchiveRows.find(candidate => !candidate.cells[row.targetColumn]);
          if (!archiveRow) {
            archiveRow = makeRow();
            expenseArchiveRows.push(archiveRow);
          }
          archiveRow.cells[row.targetColumn] = row.expense!.amount;
          archiveRow.currencies.push({ col: row.targetColumn, currency: row.expense!.currency });
          // Keep the accounting reason readable and add the person who received
          // the payment at the end, without adding another visible table column.
          const note = [row.basis, row.issuedTo ? `(${row.issuedTo})` : ""].filter(Boolean).join(" ");
          if (note) archiveRow.notes.push({ col: row.targetColumn, text: note });
        });

        archiveRows.push(...incomeArchiveRows, ...expenseArchiveRows);
      });
      const table = [headersRow, ...archiveRows.map(row => row.cells)];
      // PDF exports replace the complete archive table. Remove notes from the
      // previous period before writing, otherwise notes on cleared rows remain.
      const archiveMetaResponse = await fetch(`${base}?fields=sheets.properties`, { headers });
      if (!archiveMetaResponse.ok) return json({ error: "Could not resolve the archive sheet for note cleanup" }, 500);
      const archiveMeta = await archiveMetaResponse.json();
      const archiveSheet = configuredSheet(archiveMeta, range);
      if (typeof archiveSheet?.properties?.sheetId !== "number") return json({ error: "Archive sheet was not found for note cleanup" }, 500);
      // The configured PDF ranges are owned by this export. Do not silently
      // extend them into adjacent spreadsheet columns when the schema grows.
      const archiveRangeParts = splitRangeParts(range, 0);
      if (!archiveRangeParts.length) return json({ error: "Invalid Google Sheets range" }, 400);
      if (archiveRangeParts.reduce((width, part) => width + part.columnCount, 0) < headersRow.length) {
        return json({ error: "Диапазон PDF-экспорта слишком узкий для всех столбцов. Расширьте диапазон в настройках." }, 400);
      }
      const bounds = rangeBounds(archiveSheet.properties.sheetId, archiveRangeParts[0].range, archiveSheet);
      const physicalColumn = (logicalColumn: number) => {
        const part = archiveRangeParts.find(candidate => logicalColumn >= candidate.valueOffset && logicalColumn < candidate.valueOffset + candidate.columnCount);
        return part ? part.startColumnIndex + logicalColumn - part.valueOffset : 0;
      };

      if (archiveRangeParts.some(part => {
        const partBounds = rangeBounds(archiveSheet.properties.sheetId, part.range, archiveSheet);
        return table.length > partBounds.endRowIndex - partBounds.startRowIndex;
      })) return json({ error: "Диапазон PDF-экспорта слишком короткий для всех строк. Расширьте диапазон в настройках." }, 400);

      // One atomic batch replaces values and notes across the configured blocks.
      // updateCells clears old cells outside the supplied rows within each range.
      const replacementRequests = archiveRangeParts.map(part => ({
        updateCells: {
          range: rangeBounds(archiveSheet.properties.sheetId, part.range, archiveSheet),
          rows: table.map((row, rowIndex) => ({ values: Array.from({ length: part.columnCount }, (_, columnOffset) => {
            const logicalColumn = part.valueOffset + columnOffset;
            const value = row[logicalColumn];
            const note = rowIndex > 0 ? archiveRows[rowIndex - 1]?.notes.find(item => item.col === logicalColumn)?.text : undefined;
            return {
              ...(value === '' || value == null ? {} : { userEnteredValue: typeof value === 'number' ? { numberValue: value } : { stringValue: String(value) } }),
              ...(note ? { note } : {}),
            };
          }) })),
          fields: 'userEnteredValue,note',
        },
      }));
      const replaceResponse = await fetch(`${base}:batchUpdate`, { method: 'POST', headers, body: JSON.stringify({ requests: replacementRequests }) });
      if (!replaceResponse.ok) throw new Error((await replaceResponse.json()).error?.message || 'Google Sheets PDF export failed');

      // Remove separators left by a previous layout, then draw a thick line
      // before each new month. Dates remain only on income rows.
      if (archiveRows.length > 0) {
        const dataStartRow = bounds.startRowIndex + 1; // skip the header
        const borderRequests = [
          ...archiveRangeParts.map(part => ({
            repeatCell: {
              range: { sheetId: archiveSheet.properties.sheetId, startRowIndex: dataStartRow, endRowIndex: bounds.endRowIndex, startColumnIndex: part.startColumnIndex, endColumnIndex: part.startColumnIndex + part.columnCount },
              // Explicit thin borders keep ordinary cells visible even when the
              // sheet's default gridlines are disabled. Background colours and
              // other template formatting remain unchanged.
              cell: { userEnteredFormat: { borders: {
                top: { style: "SOLID", color: { red: 0.72, green: 0.72, blue: 0.72 } },
                bottom: { style: "SOLID", color: { red: 0.72, green: 0.72, blue: 0.72 } },
                left: { style: "SOLID", color: { red: 0.72, green: 0.72, blue: 0.72 } },
                right: { style: "SOLID", color: { red: 0.72, green: 0.72, blue: 0.72 } },
              } } },
              fields: "userEnteredFormat.borders",
            },
          })),
          ...monthSeparatorRowIndexes.flatMap(rowOffset => archiveRangeParts.map(part => ({
            repeatCell: {
              range: { sheetId: archiveSheet.properties.sheetId, startRowIndex: bounds.startRowIndex + rowOffset, endRowIndex: bounds.startRowIndex + rowOffset + 1, startColumnIndex: part.startColumnIndex, endColumnIndex: part.startColumnIndex + part.columnCount },
              cell: { userEnteredFormat: { borders: { top: { style: "SOLID_THICK" } } } },
              fields: "userEnteredFormat.borders.top",
            },
          }))),
          ...archiveRows.flatMap((row, rowOffset) => row.currencies.map(currency => ({
            repeatCell: {
              range: {
                sheetId: archiveSheet.properties.sheetId,
                startRowIndex: dataStartRow + rowOffset,
                endRowIndex: dataStartRow + rowOffset + 1,
                startColumnIndex: physicalColumn(currency.col),
                endColumnIndex: physicalColumn(currency.col) + 1,
              },
              cell: { userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: currencyPattern(currency.currency) } } },
              fields: "userEnteredFormat.numberFormat",
            },
          }))),
        ];
        const borderResponse = await fetch(`${base}:batchUpdate`, { method: "POST", headers, body: JSON.stringify({ requests: borderRequests }) });
        if (!borderResponse.ok) return json({ error: "Google Sheets month separator formatting failed" }, 500);
      }

      return json({ success: true });
    }
    return json({ error: "Unsupported action" }, 400);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Export failed" }, 500);
  }
});
