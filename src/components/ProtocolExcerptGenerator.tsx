import { useEffect, useState } from 'react';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb } from 'pdf-lib';
import { FileDown, MessageSquare, ReceiptText, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CurrencyConverter } from '@/components/CurrencyConverter';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import currencyConvertIcon from '@/assets/currency-convert-icon.png';
import { ROBOTO_FONT_BASE64 } from '@/lib/robotoFont';

type Protocol = {
  id: string;
  council: string;
  protocol_date: string;
  protocol_time: string;
  place: string;
  present: string[];
  absent: string[];
  content: string;
  archived: boolean;
  pastor_name?: string;
};

type ExpenseOrderDraft = {
  date: string;
  amount: number;
  currency: string;
  department: string;
  account: string;
  paymentTitle: string;
  accountOwner: string;
  isCash: boolean;
  basis: string;
  pdfBase64: string;
};

type Props = {
  protocols: Protocol[];
  churchName: string;
  secretaryName: string;
  secretarySignature: string;
  onSave: (protocol: Protocol, content: string, validity: string, pdfBase64: string, createExpenseOrder?: boolean, expenseOrder?: ExpenseOrderDraft) => Promise<void>;
  editingExcerpt?: Protocol | null;
};

const formatDate = (date: string, time?: string) =>
  `${new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${date}T12:00:00`))} г.${time ? ` ${time}` : ''}`;

const todayIso = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

const bytesToBase64 = (bytes: Uint8Array) => {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
};

const base64ToBytes = (value: string) => Uint8Array.from(atob(value.replace(/^data:application\/pdf;base64,/, '')), character => character.charCodeAt(0));

// The public payout form uses this wording in its printed receipt. Keeping it
// here means the order created from a protocol has the same printable fields.
const payoutAmountInWords = (amount: number, currency: string) => {
  const ones = ['', 'jeden', 'dwa', 'trzy', 'cztery', 'pięć', 'sześć', 'siedem', 'osiem', 'dziewięć', 'dziesięć', 'jedenaście', 'dwanaście', 'trzynaście', 'czternaście', 'piętnaście', 'szesnaście', 'siedemnaście', 'osiemnaście', 'dziewiętnaście'];
  const tens = ['', '', 'dwadzieścia', 'trzydzieści', 'czterdzieści', 'pięćdziesiąt', 'sześćdziesiąt', 'siedemdziesiąt', 'osiemdziesiąt', 'dziewięćdziesiąt'];
  const hundreds = ['', 'sto', 'dwieście', 'trzysta', 'czterysta', 'pięćset', 'sześćset', 'siedemset', 'osiemset', 'dziewięćset'];
  const spellHundreds = (value: number): string => {
    if (value < 20) return ones[value];
    if (value < 100) return `${tens[Math.floor(value / 10)]}${value % 10 ? ` ${ones[value % 10]}` : ''}`;
    return `${hundreds[Math.floor(value / 100)]}${value % 100 ? ` ${spellHundreds(value % 100)}` : ''}`;
  };
  const whole = Math.floor(amount);
  const groupWord = (value: number, forms: [string, string, string]) => {
    const lastTwo = value % 100;
    if (lastTwo >= 11 && lastTwo <= 19) return forms[2];
    if (value % 10 === 1) return forms[0];
    if (value % 10 >= 2 && value % 10 <= 4) return forms[1];
    return forms[2];
  };
  const groups: Array<[number, [string, string, string] | null]> = [
    [Math.floor(whole / 1_000_000_000), ['miliard', 'miliardy', 'miliardów']],
    [Math.floor(whole / 1_000_000) % 1000, ['milion', 'miliony', 'milionów']],
    [Math.floor(whole / 1000) % 1000, ['tysiąc', 'tysiące', 'tysięcy']],
    [whole % 1000, null],
  ];
  const currencyWord = currency === 'PLN' ? (whole % 100 >= 11 && whole % 100 <= 19 ? 'złotych' : whole % 10 === 1 ? 'złoty' : whole % 10 >= 2 && whole % 10 <= 4 ? 'złote' : 'złotych') : currency;
  const valueParts = groups.flatMap(([group, forms]) => {
    if (!group) return [];
    return forms ? [`${spellHundreds(group)} ${groupWord(group, forms)}`] : [spellHundreds(group)];
  });
  const value = `${valueParts.length ? valueParts.join(' ') : 'zero'} ${currencyWord}`.trim();
  const cents = Math.round((amount - whole) * 100);
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}${cents ? ` ${cents}/100` : ''}`;
};

const numberedLines = (content: string) => content.split(/\r?\n/).map(value => value.trim()).filter(value => /^\d+(?:\.\d+)*\.\s+/.test(value));

const expenseDepartments = [
  'Админ-хозяйственный отдел',
  'Благотворительный отдел',
  'Детский отдел',
  'Диаконский отдел',
  'Женский отдел',
  'Миссионерский отдел',
  'Молодежный отдел',
  'Пасторский отдел',
  'Подростковый отдел',
  'Медиа отдел',
  'Мужской отдел',
  'Музыкальный отдел',
  'Общецерковный отдел',
  'Прочее (расход)',
  'Решение братского совета',
  'Ученичества отдел',
];

const excerptSelection = (content: string) => {
  const lines: string[] = [];
  const comments: Record<string, string> = {};
  const validities: Record<string, string> = {};
  let currentLine = '';
  for (const rawValue of content.split(/\r?\n/)) {
    const value = rawValue.trim();
    if (!value) continue;
    if (/^\d+(?:\.\d+)*\.\s+/.test(value)) {
      currentLine = value;
      lines.push(value);
      continue;
    }
    if (!currentLine) continue;
    if (/^Срок действия:\s*/i.test(value)) {
      validities[currentLine] = value.replace(/^Срок действия:\s*/i, '');
      continue;
    }
    const comment = value.replace(/^Комментарий:\s*/i, '');
    comments[currentLine] = [comments[currentLine], comment].filter(Boolean).join('\n');
  }
  return { lines, comments, validities };
};

export function ProtocolExcerptGenerator({ protocols, churchName, secretaryName, secretarySignature, onSave, editingExcerpt }: Props) {
  const archived = protocols.filter(protocol => protocol.archived);
  const [selectedProtocolIds, setSelectedProtocolIds] = useState<string[]>([]);
  const [selectedLines, setSelectedLines] = useState<string[]>([]);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [validities, setValidities] = useState<Record<string, string>>({});
  const [commentEditorLine, setCommentEditorLine] = useState<string | null>(null);
  const [creatingPdf, setCreatingPdf] = useState(false);
  const [savingExpenseOrder, setSavingExpenseOrder] = useState(false);
  const [expenseDraftOpen, setExpenseDraftOpen] = useState(false);
  const [expenseConverterOpen, setExpenseConverterOpen] = useState(false);
  const [expenseAmount, setExpenseAmount] = useState('');
  const [expenseCurrency, setExpenseCurrency] = useState('PLN');
  const [expenseDepartment, setExpenseDepartment] = useState('');
  const [expenseAccount, setExpenseAccount] = useState('');
  const [expensePaymentTitle, setExpensePaymentTitle] = useState('');
  const [expenseAccountOwner, setExpenseAccountOwner] = useState('');
  const [expenseCash, setExpenseCash] = useState(false);
  const [expenseDate, setExpenseDate] = useState(todayIso);
  const [excerptPdfBase64, setExcerptPdfBase64] = useState('');
  const candidates = editingExcerpt && !archived.some(item => item.id === editingExcerpt.id) ? [editingExcerpt, ...archived] : archived;
  const selectedProtocols = candidates.filter(item => selectedProtocolIds.includes(item.id));
  const protocol = selectedProtocols[0];
  const lineKey = (protocolId: string, line: string) => `${protocolId}::${line}`;
  const selectedEntries = selectedProtocols.flatMap(item => numberedLines(item.content).map(line => ({ protocol: item, line, key: lineKey(item.id, line) })));

  useEffect(() => {
    if (!editingExcerpt) return;
    setSelectedProtocolIds([editingExcerpt.id]);
    const selection = excerptSelection(editingExcerpt.content);
    setSelectedLines(selection.lines.map(line => lineKey(editingExcerpt.id, line)));
    setComments(Object.fromEntries(Object.entries(selection.comments).map(([line, value]) => [lineKey(editingExcerpt.id, line), value])));
    setValidities(Object.fromEntries(Object.entries(selection.validities).map(([line, value]) => [lineKey(editingExcerpt.id, line), value])));
    const storedValidity = editingExcerpt.pastor_name?.split('|')[1];
    if (storedValidity === 'До следующего решения' || storedValidity === 'Одноразовая') {
      setValidities(current => Object.fromEntries(selection.lines.map(line => {
        const key = lineKey(editingExcerpt.id, line);
        return [key, current[key] || storedValidity];
      })));
    }
  }, [editingExcerpt]);

  const toggleProtocol = (id: string) => {
    setSelectedProtocolIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
    setSelectedLines([]);
    setComments({});
    setValidities({});
    setCommentEditorLine(null);
  };

  const toggleLine = (line: string) => setSelectedLines(current => {
    if (!current.includes(line)) return [...current, line];
    setComments(previous => {
      const next = { ...previous };
      delete next[line];
      return next;
    });
    setValidities(previous => {
      const next = { ...previous };
      delete next[line];
      return next;
    });
    setCommentEditorLine(currentEditor => currentEditor === line ? null : currentEditor);
    return current.filter(item => item !== line);
  });

  const validityFor = (line: string) => validities[line] || '';
  const hasCompleteValidities = selectedLines.length > 0 && selectedLines.every(line => Boolean(validityFor(line)));
  const excerptContent = selectedEntries.filter(item => selectedLines.includes(item.key)).map(({ protocol: sourceProtocol, line, key }) => {
    const comment = comments[key]?.trim();
    return [`Протокол от ${formatDate(sourceProtocol.protocol_date, sourceProtocol.protocol_time)}`, line, comment ? `Комментарий: ${comment}` : '', `Срок действия: ${validityFor(key)}`].filter(Boolean).join('\n');
  }).join('\n');

  const savePdf = async (createExpenseOrder = false) => {
    if (!protocol || selectedLines.length === 0 || !hasCompleteValidities) return;
    setCreatingPdf(true);
    try {
      const pdf = await PDFDocument.create();
      pdf.registerFontkit(fontkit);
      const font = await pdf.embedFont(Uint8Array.from(atob(ROBOTO_FONT_BASE64), character => character.charCodeAt(0)));
      const width = 595.28, height = 841.89, margin = 58;
      const page = pdf.addPage([width, height]);
      let y = height - 58;
      const write = (value: string, size = 11, gap = 6, options: { x?: number; color?: ReturnType<typeof rgb> } = {}) => {
        let row = '';
        for (const word of value.trim().split(/\s+/)) {
          const candidate = row ? `${row} ${word}` : word;
          if (font.widthOfTextAtSize(candidate, size) > width - margin * 2 && row) {
            page.drawText(row, { x: options.x ?? margin, y, size, font, color: options.color ?? rgb(0, 0, 0) });
            y -= size + gap;
            row = word;
          } else row = candidate;
        }
        if (row) {
          page.drawText(row, { x: options.x ?? margin, y, size, font, color: options.color ?? rgb(0, 0, 0) });
          y -= size + gap;
        }
      };
      if (churchName) {
        page.drawRectangle({ x: 0, y: height - 92, width, height: 92, color: rgb(.14, .13, .13) });
        const size = 20;
        page.drawText(churchName, { x: Math.max(20, (width - font.widthOfTextAtSize(churchName, size)) / 2), y: height - 54, size, font, color: rgb(1, 1, 1) });
        y = height - 122;
      }
      write(formatDate(protocol.protocol_date, protocol.protocol_time), 10, 28);
      const title = 'Выписка из протокола';
      page.drawText(title, { x: (width - font.widthOfTextAtSize(title, 16)) / 2, y, size: 16, font });
      y -= 40;
      write(`Место: ${protocol.place || '-'}`);
      write(`Присутствовали: ${protocol.present.join(', ') || '-'}`);
      write(`Отсутствовали: ${protocol.absent.join(', ') || '-'}`);
      y -= 20;
      page.drawLine({ start: { x: margin, y }, end: { x: width - margin, y }, thickness: .8, color: rgb(.45, .45, .45) });
      y -= 32;
      let previousProtocolId = '';
      selectedEntries.filter(item => selectedLines.includes(item.key)).forEach(({ protocol: sourceProtocol, line, key }) => {
        if (previousProtocolId !== sourceProtocol.id) {
          write(`Протокол от ${formatDate(sourceProtocol.protocol_date, sourceProtocol.protocol_time)}${sourceProtocol.place ? ` · ${sourceProtocol.place}` : ''}`, 10, 8, { color: rgb(.25, .25, .25) });
          previousProtocolId = sourceProtocol.id;
        }
        write(line, 11, 8);
        const comment = comments[key]?.trim();
        if (comment) {
          write(`(${comment})`, 9, 5, { x: margin + 14, color: rgb(.35, .35, .35) });
          y -= 5;
        }
        write(`Срок действия: ${validityFor(key)}`, 9, 5, { x: margin + 14, color: rgb(.35, .35, .35) });
        y -= 8;
      });
      const signatureY = 105;
      if (secretarySignature) {
        const image = await pdf.embedPng(secretarySignature);
        const scale = Math.min(145 / image.width, 52 / image.height);
        page.drawImage(image, { x: margin, y: signatureY - 52, width: image.width * scale, height: image.height * scale });
      }
      page.drawText('Выписку составил, секретарь', { x: margin, y: signatureY + 20, size: 9, font });
      page.drawText(secretaryName || '____________________', { x: margin, y: signatureY, size: 11, font });
      const bytes = await pdf.save();
      const pdfBase64 = bytesToBase64(bytes);
      const distinctValidities = [...new Set(selectedLines.map(validityFor))];
      if (createExpenseOrder) {
        setExcerptPdfBase64(pdfBase64);
        setExpenseDate(todayIso());
        setExpenseCash(false);
        setExpenseDraftOpen(true);
      } else {
        await onSave(protocol, excerptContent, distinctValidities.length === 1 ? distinctValidities[0] : 'Несколько сроков', pdfBase64);
      }
    } finally {
      setCreatingPdf(false);
    }
  };

  const saveExpenseOrder = async () => {
    if (!protocol || !excerptPdfBase64 || !expenseDepartment || !(Number(expenseAmount) > 0) || (!expenseCash && !expenseAccount.trim())) return;
    setSavingExpenseOrder(true);
    try {
      const pdf = await PDFDocument.create();
      pdf.registerFontkit(fontkit);
      const font = await pdf.embedFont(Uint8Array.from(atob(ROBOTO_FONT_BASE64), character => character.charCodeAt(0)));
      // Match the public payout link: the first page is a Polish payout receipt
      // with bordered fields and signature areas, followed by the excerpt PDF.
      const width = 595.28, height = 841.89, margin = 58;
      const page = pdf.addPage([width, height]);
      const tableWidth = width - margin * 2;
      const labelWidth = 142;
      const valueWidth = tableWidth - labelWidth;
      const rowHeight = 28;
      const padding = 8;
      const amount = Number(expenseAmount);
      const wrap = (value: string, maxWidth: number, size = 10) => value.split(/\r?\n/).flatMap(paragraph => {
        const words = paragraph.trim().split(/\s+/).filter(Boolean);
        if (!words.length) return [''];
        const result: string[] = [];
        let line = '';
        words.forEach(word => {
          const next = line ? `${line} ${word}` : word;
          if (font.widthOfTextAtSize(next, size) > maxWidth && line) { result.push(line); line = word; } else line = next;
        });
        if (line) result.push(line);
        return result;
      });
      const writeWrapped = (value: string, x: number, top: number, maxWidth: number, size = 10) => {
        const result = wrap(value, maxWidth, size);
        // A multi-line value must start at the top of its cell. Starting it
        // from the vertical centre made long protocol text run through the
        // bottom border and into the next row.
        const firstLineY = top - padding - size;
        result.forEach((lineValue, index) => page.drawText(lineValue, { x, y: firstLineY - index * (size + 3), size, font }));
        return result.length;
      };
      const cell = (x: number, top: number, cellWidth: number, cellHeight: number, value: string, shaded = false, size = 10) => {
        if (shaded) page.drawRectangle({ x, y: top - cellHeight, width: cellWidth, height: cellHeight, color: rgb(.94, .94, .94) });
        page.drawRectangle({ x, y: top - cellHeight, width: cellWidth, height: cellHeight, borderColor: rgb(0, 0, 0), borderWidth: .45 });
        const lines = wrap(value, cellWidth - padding * 2, size);
        const textTop = lines.length > 1
          ? top
          : top - cellHeight / 2 + size / 2 - 1 + padding + size;
        writeWrapped(value, x + padding, textTop, cellWidth - padding * 2, size);
      };
      const tableRow = (top: number, label: string, value: string, cellHeight = rowHeight) => {
        cell(margin, top, labelWidth, cellHeight, label, true);
        cell(margin + labelWidth, top, valueWidth, cellHeight, value);
      };
      const heading = churchName || 'KOŚCIÓŁ BIBLIJNYCH CHRZEŚCIJAN W WARSZAWIE';
      page.drawText(heading, { x: (width - font.widthOfTextAtSize(heading, 11)) / 2, y: height - 55, size: 11, font });
      const title = 'Dowód wypłaty';
      page.drawText(title, { x: (width - font.widthOfTextAtSize(title, 16)) / 2, y: height - 92, size: 16, font });
      let top = height - 130;
      const halfTable = (tableWidth - 12) / 2;
      const dateValueWidth = halfTable - 62;
      cell(margin, top, 62, rowHeight, 'Data', true);
      cell(margin + 62, top, dateValueWidth, rowHeight, expenseDate);
      const amountX = margin + halfTable + 12;
      cell(amountX, top, 85, rowHeight, `Kwota (${expenseCurrency})`, true);
      cell(amountX + 85, top, halfTable - 85, rowHeight, `${amount.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${expenseCurrency}`);
      top -= rowHeight + 18;
      tableRow(top, 'Wydano (imię i nazwisko)', secretaryName || '____________________');
      top -= rowHeight;
      const transferDetails = expenseCash
        ? 'Наличными'
        : [
          expensePaymentTitle.trim() ? `Tytuł: ${expensePaymentTitle.trim()}` : '',
          expenseAccountOwner.trim(),
          expenseAccount.trim(),
        ].filter(Boolean).join('\n');
      const transferRows = Math.max(1, wrap(transferDetails, valueWidth - padding * 2).length);
      const transferHeight = Math.max(rowHeight, transferRows * 13 + padding * 2 + 4);
      tableRow(top, 'Konto do przelewu', transferDetails, transferHeight);
      top -= transferHeight;
      tableRow(top, 'Nazwa działu', expenseDepartment);
      top -= rowHeight;
      const basisRows = Math.max(2, wrap(excerptContent, valueWidth - padding * 2).length);
      // Grow the row for the whole protocol decision, leaving padding below
      // the last line instead of letting it cross into "Kwota słownie".
      const basisHeight = Math.max(72, basisRows * 13 + padding * 2 + 4);
      tableRow(top, 'Na podstawie', excerptContent, basisHeight);
      top -= basisHeight;
      const amountWords = payoutAmountInWords(amount, expenseCurrency);
      const wordsHeight = 58;
      tableRow(top, 'Kwota słownie', amountWords, wordsHeight);
      top -= wordsHeight + 34;
      const signatureHeight = 72;
      const divider = margin + Math.round(tableWidth * .58);
      page.drawRectangle({ x: margin, y: top - signatureHeight, width: tableWidth, height: signatureHeight, borderColor: rgb(0, 0, 0), borderWidth: .55 });
      page.drawLine({ start: { x: divider, y: top }, end: { x: divider, y: top - signatureHeight }, thickness: .55, color: rgb(0, 0, 0) });
      page.drawText('Podpis odbiorcy:', { x: margin + padding, y: top - 18, size: 10, font });
      if (secretarySignature) {
        const image = await pdf.embedPng(secretarySignature);
        const scale = Math.min((tableWidth - (divider - margin) - 20) / image.width, 48 / image.height);
        page.drawImage(image, { x: divider + 10, y: top - 58, width: image.width * scale, height: image.height * scale });
      }
      // Keep a visible gap between the secretary/recipient block and the
      // cashier block so their signatures can never touch.
      top -= signatureHeight + 28;
      const cashierHeight = 74;
      page.drawRectangle({ x: margin, y: top - cashierHeight, width: tableWidth, height: cashierHeight, borderColor: rgb(0, 0, 0), borderWidth: .45 });
      page.drawLine({ start: { x: divider, y: top }, end: { x: divider, y: top - cashierHeight }, thickness: .45, color: rgb(0, 0, 0) });
      page.drawText('Kasjer:', { x: margin + padding, y: top - 18, size: 10, font });
      page.drawText('Podpis kasjera:', { x: divider + padding, y: top - 18, size: 10, font });
      const excerptPdf = await PDFDocument.load(base64ToBytes(excerptPdfBase64));
      const excerptPages = await pdf.copyPages(excerptPdf, excerptPdf.getPageIndices());
      excerptPages.forEach(item => pdf.addPage(item));
      const pdfBase64 = bytesToBase64(await pdf.save());
      await onSave(protocol, excerptContent, 'Расходный ордер', '', false, {
        date: expenseDate,
        amount: Number(expenseAmount),
        currency: expenseCurrency,
        department: expenseDepartment,
        account: expenseAccount.trim(),
        paymentTitle: expensePaymentTitle.trim(),
        accountOwner: expenseAccountOwner.trim(),
        isCash: expenseCash,
        basis: excerptContent,
        pdfBase64,
      });
      setExpenseDraftOpen(false);
    } finally {
      setSavingExpenseOrder(false);
    }
  };

  return <section className="w-full max-w-6xl space-y-5 rounded-xl border bg-card p-5 shadow-sm sm:p-8">
    <div><h1 className="text-2xl font-bold">Выписка из протокола</h1><p className="mt-1 text-muted-foreground">Отметьте один или несколько архивных протоколов и выберите пункты решений для общей выписки.</p></div>
    <div className="space-y-2"><p className="text-sm font-medium">Протоколы из архива</p><details className="rounded-lg border bg-background"><summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-sm"><span>{selectedProtocolIds.length ? `Выбрано протоколов: ${selectedProtocolIds.length}` : 'Выберите один или несколько протоколов'}</span><span className="text-muted-foreground">⌄</span></summary><div className="space-y-1 border-t p-2">
      {candidates.length ? candidates.map(item => <label key={item.id} className="flex cursor-pointer items-center gap-3 rounded-md p-2 hover:bg-muted/50"><input type="checkbox" checked={selectedProtocolIds.includes(item.id)} onChange={() => toggleProtocol(item.id)} className="h-4 w-4"/><span className="text-sm">{formatDate(item.protocol_date, item.protocol_time)} — {item.place || 'место не указано'}</span></label>) : <p className="p-2 text-sm text-muted-foreground">В архиве пока нет протоколов.</p>}
    </div></details></div>
    {selectedProtocols.map(sourceProtocol => {
      const sourceLines = numberedLines(sourceProtocol.content);
      return <div key={sourceProtocol.id} className="space-y-3 rounded-lg border p-4">
        <p className="text-sm font-medium">Пункты: {formatDate(sourceProtocol.protocol_date, sourceProtocol.protocol_time)}{sourceProtocol.place ? ` · ${sourceProtocol.place}` : ''}</p>
        {sourceLines.length ? sourceLines.map(line => {
          const key = lineKey(sourceProtocol.id, line);
          const selected = selectedLines.includes(key);
          const editorOpen = commentEditorLine === key;
          return <div key={key} className="rounded-md p-2 hover:bg-muted/50">
            <div className="flex items-start gap-3"><input type="checkbox" checked={selected} onChange={() => toggleLine(key)} className="mt-1 h-4 w-4"/><span className="flex-1 text-sm">{line}</span>{selected && <Button type="button" variant={editorOpen || comments[key] ? 'secondary' : 'outline'} size="sm" className="shrink-0" onClick={() => setCommentEditorLine(current => current === key ? null : key)}><MessageSquare className="mr-1 h-4 w-4"/>Комментарий</Button>}</div>
            {selected && <label className="ml-7 mt-3 block max-w-sm space-y-1 text-xs font-medium text-muted-foreground">Срок действия этого пункта *<select value={validityFor(key)} onChange={event => setValidities(current => ({ ...current, [key]: event.target.value }))} required className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground"><option value="" disabled>Выбрать</option><option>До следующего решения</option><option>Одноразовая</option></select></label>}
            {selected && editorOpen && <div className="ml-7 mt-3 space-y-2"><label className="text-xs font-medium text-muted-foreground">Комментарий будет размещён под этим пунктом в выписке PDF</label><textarea value={comments[key] || ''} onChange={event => setComments(current => ({ ...current, [key]: event.target.value }))} rows={3} placeholder="Введите комментарий" className="flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm"/></div>}
          </div>;
        }) : <p className="text-sm text-muted-foreground">В этом протоколе не найдены нумерованные пункты.</p>}
      </div>;
    })}
    <div className="flex flex-wrap gap-2">
      <Button type="button" disabled={!protocol || !hasCompleteValidities || creatingPdf} onClick={() => void savePdf()}>{creatingPdf ? 'Создание PDF…' : <><FileDown className="mr-2 h-4 w-4"/>Сохранить PDF</>}</Button>
      <Button type="button" variant="outline" disabled={!protocol || !hasCompleteValidities || creatingPdf} onClick={() => void savePdf(true)}><ReceiptText className="mr-2 h-4 w-4"/>Добавить в расходный ордер</Button>
    </div>
    {expenseDraftOpen && protocol && <div className="relative space-y-5 rounded-xl border border-primary/30 bg-primary/5 p-4 sm:p-6">
      <Button type="button" variant="ghost" size="icon" className="absolute right-3 top-3" title="Закрыть добавление расходного ордера" aria-label="Закрыть добавление расходного ордера" onClick={() => { setExpenseDraftOpen(false); setExcerptPdfBase64(''); }}><X className="h-5 w-5"/></Button>
      <div className="pr-10"><h2 className="text-xl font-bold">Дополнительные данные расходного ордера</h2><p className="mt-1 text-sm text-muted-foreground">Данные остаются в разделе протоколов и переносятся в бланк расходного ордера. Выписка будет вложена второй страницей PDF.</p></div>
      <div className="grid gap-4 sm:grid-cols-3"><label className="space-y-2 text-sm font-medium">Дата<Input type="date" value={expenseDate} readOnly/></label><label className="space-y-2 text-sm font-medium">Сумма *<Input type="number" min="0" step="0.01" value={expenseAmount} onChange={event => setExpenseAmount(event.target.value)} placeholder="0,00"/></label><label className="space-y-2 text-sm font-medium">Валюта<select value={expenseCurrency} onChange={event => setExpenseCurrency(event.target.value)} className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"><option>PLN</option><option>EUR</option><option>USD</option><option>UAH</option></select></label><div className="flex items-center justify-between sm:col-span-3"><span className="text-sm font-medium">Наличными</span><Switch checked={expenseCash} onCheckedChange={setExpenseCash}/></div><label className="space-y-2 text-sm font-medium sm:col-span-3">Счёт для перевода{expenseCash ? '' : ' *'}<Input value={expenseAccount} onChange={event => setExpenseAccount(event.target.value)} placeholder="Введите номер счёта или телефон" disabled={expenseCash} required={!expenseCash}/></label><label className="space-y-2 text-sm font-medium sm:col-span-3">Назначение платежа ( Tytuł )<Input value={expensePaymentTitle} onChange={event => setExpensePaymentTitle(event.target.value)} placeholder="Введите назначение платежа" disabled={expenseCash}/></label><label className="space-y-2 text-sm font-medium sm:col-span-3">Имя Фамилия или Организация<Input value={expenseAccountOwner} onChange={event => setExpenseAccountOwner(event.target.value)} placeholder="Введите имя, фамилию или название организации" disabled={expenseCash}/></label></div>
      <Button type="button" variant="outline" className="w-fit" onClick={() => setExpenseConverterOpen(true)} title="Конвертировать валюту"><img src={currencyConvertIcon} alt="" className="mr-2 h-5 w-5"/>Конвертировать валюту</Button>
      <CurrencyConverter
        isOpen={expenseConverterOpen}
        onClose={() => setExpenseConverterOpen(false)}
        onApply={(amount, currency) => {
          setExpenseAmount(amount);
          setExpenseCurrency(currency);
        }}
        currentAmount={expenseAmount}
        currentCurrency={expenseCurrency}
        language="ru"
      />
      <div className="space-y-3 rounded-lg border bg-card p-4"><p className="font-medium">Дополнительные сведения</p><label className="block space-y-2 text-sm font-medium">Отдел *<select value={expenseDepartment} onChange={event => setExpenseDepartment(event.target.value)} className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"><option value="" disabled>Выберите отдел</option>{expenseDepartments.map(department => <option key={department} value={department}>{department}</option>)}</select></label></div>
      <p className="text-xs text-muted-foreground">В итоговом PDF первая страница — расходный ордер, вторая — выписка из протокола. Подпись секретаря и выписка прикладываются автоматически.</p>
      <Button type="button" disabled={savingExpenseOrder || !expenseDepartment || !(Number(expenseAmount) > 0) || (!expenseCash && !expenseAccount.trim())} onClick={() => void saveExpenseOrder()}>{savingExpenseOrder ? 'Сохранение…' : <><FileDown className="mr-2 h-4 w-4"/>Сохранить расходный ордер</>}</Button>
    </div>}
  </section>;
}
