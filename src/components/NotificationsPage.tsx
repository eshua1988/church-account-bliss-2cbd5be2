import { useState, useEffect, useRef } from 'react';
import { Mail, Check, CheckCheck, Trash2, X, Download, Loader2, ImageOff, ImagePlus, Banknote, BellRing, Archive, FolderArchive, FileText, ChevronDown, Building2, Pencil, Copy, Share2, RotateCcw, Search, SlidersHorizontal } from 'lucide-react';
import JSZip from 'jszip';
import { useNotifications, Notification } from '@/hooks/useNotifications';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { format } from 'date-fns';
import { supabase } from '@/integrations/supabase/client';
import { downloadPdfBlob, openPdfUrl } from '@/lib/pdfDownload';
import fontkit from '@pdf-lib/fontkit';
import { ROBOTO_FONT_BASE64 } from '@/lib/robotoFont';
import { useToast } from '@/hooks/use-toast';
import { useSupabaseCategories } from '@/hooks/useSupabaseCategories';
import { amountInPolishWords, type DepositCurrency } from '@/lib/amountInWords';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import {
  getNotificationArchiveMonth,
  getNotificationArchiveYear,
} from '@/lib/archiveFolders';
import { getArchivedNotifications } from '@/lib/notificationArchiveFilters';
import { syncPdfArchiveExportsOnly } from '@/components/GoogleSheetsSync';

const OTHER_DEPARTMENT_BY_TYPE = {
  income: 'Прочее (доход)',
  expense: 'Прочее (расход)',
} as const;

const normalizeRuleTerm = (term: string) => term.trim().replace(/\s+/g, ' ');

const mergeRuleTerms = (existingText: string, newTerms: string[]) => {
  const existingTerms = existingText.split(',').map(normalizeRuleTerm).filter(Boolean);
  const seen = new Set(existingTerms.map(term => term.toLowerCase()));
  const merged = [...existingTerms];

  for (const term of newTerms.map(normalizeRuleTerm).filter(Boolean)) {
    const key = term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(term);
    }
  }

  return merged.join(', ');
};

const splitRuleTerms = (text: string) =>
  String(text || '').split(',').map(normalizeRuleTerm).filter(Boolean);

const isRuleRequestNotification = (notification: Notification) =>
  notification.type === 'rule_request' ||
  notification.metadata?.request_type === 'department_rule_terms';

const isDepositNotification = (notification: Notification) =>
  notification.type === 'deposit' || notification.metadata?.document_type === 'deposit';

// R2 uploads use a short-lived URL returned by the Edge Function. During the
// migration, old deployments can still return a Supabase signed-upload token.
const uploadPdfToSignedTarget = async (target: any, file: Blob) => {
  if (target.r2SignedUrl) {
    const response = await fetch(target.r2SignedUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      body: file,
    });
    if (!response.ok) throw new Error(`R2 upload failed: HTTP ${response.status}`);
    return;
  }
  if (!target.path || !target.token) throw new Error('Не удалось получить доступ для сохранения PDF');
  const { error } = await supabase.storage.from('documents').uploadToSignedUrl(
    target.path,
    target.token,
    file,
    { contentType: 'application/pdf' },
  );
  if (error) throw error;
};

// Always read PDFs through the Edge Function. It first tries R2 and then the
// legacy Supabase bucket, which keeps historic PDFs editable during migration.
// In particular, do not hand the browser an R2 GET URL: old files may not yet
// exist in R2 and direct presigned requests are brittle in installed PWAs.
const downloadProtectedPdf = async (
  supabaseUrl: string,
  supabaseKey: string,
  filePath: string,
  userId: string,
) => {
  const params = new URLSearchParams({ action: 'download', filePath, userId });
  const response = await fetch(`${supabaseUrl}/functions/v1/upload-payout-pdf?${params}`, {
    headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || `Ошибка загрузки PDF: HTTP ${response.status}`);
  }
  return response.blob();
};

// Signature canvases keep a large transparent/white margin around the ink.
// Embedding that whole canvas makes the actual handwritten stroke look tiny.
// Crop it first, preserving a small safe padding, so it fills the PDF cell
// without being stretched.
const cropSignatureDataUrl = async (dataUrl: string) => {
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Не удалось обработать подпись'));
    image.src = dataUrl;
  });

  const source = document.createElement('canvas');
  source.width = image.naturalWidth || image.width;
  source.height = image.naturalHeight || image.height;
  const sourceContext = source.getContext('2d', { willReadFrequently: true });
  if (!sourceContext || source.width === 0 || source.height === 0) return dataUrl;
  sourceContext.drawImage(image, 0, 0, source.width, source.height);

  const pixels = sourceContext.getImageData(0, 0, source.width, source.height).data;
  let left = source.width;
  let top = source.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < source.height; y += 1) {
    for (let x = 0; x < source.width; x += 1) {
      const index = (y * source.width + x) * 4;
      const alpha = pixels[index + 3];
      const brightness = (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3;
      // White canvas background is ignored; any visible darker pen stroke is kept.
      if (alpha > 16 && brightness < 245) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
  }
  if (right < left || bottom < top) return dataUrl;

  const padding = Math.max(12, Math.round(Math.max(right - left, bottom - top) * 0.08));
  const cropLeft = Math.max(0, left - padding);
  const cropTop = Math.max(0, top - padding);
  const cropRight = Math.min(source.width, right + padding + 1);
  const cropBottom = Math.min(source.height, bottom + padding + 1);
  const cropped = document.createElement('canvas');
  cropped.width = cropRight - cropLeft;
  cropped.height = cropBottom - cropTop;
  cropped.getContext('2d')?.drawImage(source, cropLeft, cropTop, cropped.width, cropped.height, 0, 0, cropped.width, cropped.height);
  return cropped.toDataURL('image/png');
};

const NotificationCard = ({
  notification,
  onMarkAsRead,
  onDelete,
  resolvedDepartment,
  payoutToken,
  onApproveRuleRequest,
  onRejectRuleRequest,
  onArchive,
  onChangeDepartment,
  onEditDepositPdf,
  onEditDepositDetails,
  savingId,
  swipedId,
  onSwipe,
  selected,
  onSelectedChange,
}: {
  notification: Notification;
  onMarkAsRead: (id: string) => void;
  onDelete: (id: string) => void;
  resolvedDepartment?: string;
  payoutToken?: string;
  onApproveRuleRequest?: (notification: Notification) => void;
  onRejectRuleRequest?: (notification: Notification) => void;
  onArchive?: (notification: Notification) => void;
  onChangeDepartment?: (notification: Notification) => void;
  onEditDepositPdf?: (notification: Notification) => void;
  onEditDepositDetails?: (notification: Notification) => void;
  savingId?: string | null;
  swipedId?: string | null;
  onSwipe?: (id: string | null) => void;
  selected?: boolean;
  onSelectedChange?: (id: string, selected: boolean) => void;
}) => {
  const [isDownloading, setIsDownloading] = useState(false);
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [isSwiped, setIsSwiped] = useState(false);
  const swipeOffsetRef = useRef(0);

  const { toast } = useToast();
  const transactionId = notification.metadata?.transaction_id as string | undefined;
  const pdfPath = notification.metadata?.pdf_path as string | undefined;
  const isArchived = Boolean(notification.metadata?.archived_at);
  const isSaving = savingId === notification.id;
  const isRuleRequest = isRuleRequestNotification(notification);
  const isDeposit = notification.type === 'deposit' || notification.metadata?.document_type === 'deposit';
  const receipts = Array.isArray(notification.metadata?.receipts)
    ? notification.metadata.receipts as Array<Record<string, unknown>>
    : [];
  // Signing again replaces the existing cashier area, rather than adding a
  // second signature. Keeping the action available lets a cashier correct an
  // older PDF after changing a signature or fixing its rendering.
  const canSignAsCashier = true;
  const receiptCount = Math.max(
    1,
    Number(notification.metadata?.receipt_count)
      || (Array.isArray(notification.metadata?.receipts) ? notification.metadata.receipts.length : 0)
      || 1,
  );
  const requestedTerms = Array.isArray(notification.metadata?.terms)
    ? (notification.metadata.terms as unknown[]).map(String).join(', ')
    : '';

  const handleDownloadPdf = async () => {
    setIsDownloading(true);
    try {
      // Use pdf_path from metadata first (works even without transactionId)
      let filePath = pdfPath;

      if (!filePath && transactionId) {
        const userId = notification.user_id;
        const { data: files } = await supabase.storage
          .from('documents')
          .list(`${userId}/${transactionId}`);
        const pdfFile = files?.find(f => f.name.endsWith('.pdf'));
        if (pdfFile) filePath = `${userId}/${transactionId}/${pdfFile.name}`;
      }

      if (!filePath) {
        toast({ title: 'PDF не найден', description: 'Файл ещё не загружен или был удалён', variant: 'destructive' });
        return;
      }

      // Fetch through the Edge Function. It reads R2 server-to-server, so the
      // browser never receives an R2 signed URL that could be cached or altered.
      const supabaseUrl = (supabase as any).supabaseUrl as string;
      const supabaseKey = (supabase as any).supabaseKey as string;
      const userId = notification.user_id;
      const params = new URLSearchParams({ action: 'download', filePath, userId });
      const res = await fetch(
        `${supabaseUrl}/functions/v1/upload-payout-pdf?${params}`,
        { headers: { 'apikey': supabaseKey, 'Authorization': `Bearer ${supabaseKey}` } }
      );
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      const objectUrl = URL.createObjectURL(await res.blob());
      openPdfUrl(objectUrl);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } catch (e) {
      console.error('PDF download error:', e);
      toast({ title: 'Ошибка загрузки PDF', variant: 'destructive' });
    } finally {
      setIsDownloading(false);
    }
  };

  const issuedTo = notification.metadata?.issued_to as string | undefined;
  const departmentName = (notification.metadata?.department_name as string | undefined) || resolvedDepartment;
  const amount = notification.metadata?.amount as number | undefined;
  const currency = notification.metadata?.currency as string | undefined;
  const imagesSkipped = notification.metadata?.images_skipped as boolean | undefined;
  const attachmentsAdded = Boolean(notification.metadata?.attachments_added);
  const movedToExpenses = Boolean(notification.metadata?.moved_to_expenses);
  const addedReceiptCount = Math.max(0, Number(notification.metadata?.receipt_count) || 0);
  const baseUrl = window.location.origin + import.meta.env.BASE_URL.replace(/\/$/, '');
  const payoutUrl = payoutToken
    ? `${baseUrl}/payout/${payoutToken}?name=${encodeURIComponent(issuedTo || '')}`
    : undefined;

  const BTN_W = 64;
  const mobileButtonCount =
    1 + // delete — always
    (!notification.is_read ? 1 : 0) + // mark as read
    (isRuleRequest ? 2 : 0) +
    (imagesSkipped && payoutUrl ? 1 : 0) +
    ((pdfPath || transactionId) ? 1 : 0) +
    (onArchive && !isArchived && (pdfPath || transactionId) ? 1 : 0) +
    (onChangeDepartment && notification.type === 'payout' && !isRuleRequest ? 1 : 0) +
    (onEditDepositDetails && isDeposit && !isRuleRequest ? 1 : 0) +
    (onEditDepositPdf && canSignAsCashier && (isDeposit || notification.type === 'payout') && !isRuleRequest ? 1 : 0);
  const SWIPE_MAX = mobileButtonCount * BTN_W;
  const SWIPE_THRESHOLD = 50;

  // Close this card if another was swiped open
  const isThisSwiped = swipedId === notification.id;
  useEffect(() => {
    if (!isThisSwiped && isSwiped) {
      setIsSwiped(false);
      swipeOffsetRef.current = 0;
      setSwipeOffset(0);
    }
  }, [isThisSwiped]);

  // Resync swipe offset when button count changes (e.g. is_read updated → tray shrinks/grows)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (isSwiped) {
      swipeOffsetRef.current = SWIPE_MAX;
      setSwipeOffset(SWIPE_MAX);
    }
  }, [SWIPE_MAX]);

  const doClose = () => {
    setIsSwiped(false);
    swipeOffsetRef.current = 0;
    setSwipeOffset(0);
    onSwipe?.(null);
  };
  const doOpen = () => {
    setIsSwiped(true);
    swipeOffsetRef.current = SWIPE_MAX;
    setSwipeOffset(SWIPE_MAX);
    onSwipe?.(notification.id);
  };
  const touchStartX = useRef(0);
  const touchStartY = useRef(0);
  const isDragging = useRef(false);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
    touchStartY.current = e.touches[0].clientY;
    isDragging.current = true;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!isDragging.current) return;
    const dx = touchStartX.current - e.touches[0].clientX;
    const dy = Math.abs(e.touches[0].clientY - touchStartY.current);
    if (dy > 15 && dy > Math.abs(dx)) {
      // A normal vertical scroll must never leave action buttons covering a
      // notification card. This was especially visible on phones.
      isDragging.current = false;
      doClose();
      return;
    }
    const base = isSwiped ? SWIPE_MAX : 0;
    const next = Math.max(0, Math.min(base + dx, SWIPE_MAX));
    swipeOffsetRef.current = next;
    setSwipeOffset(next);
  };

  const handleTouchEnd = () => {
    isDragging.current = false;
    if (swipeOffsetRef.current > SWIPE_THRESHOLD) {
      doOpen();
    } else {
      doClose();
    }
  };

  // Action buttons — shared between desktop bottom row and mobile swipe tray
  const actionButtons = (
    <>
      {onEditDepositDetails && isDeposit && !isRuleRequest && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs"
          onClick={() => { onEditDepositDetails(notification); doClose(); }}
          disabled={isSaving}
          title={pdfPath?.split('/').pop() || 'Изменить суммы и валюты в PDF'}
        >
          <Pencil className="h-3 w-3" />
          PDF
        </Button>
      )}
      {onChangeDepartment && notification.type === 'payout' && !isRuleRequest && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs"
          onClick={() => { onChangeDepartment(notification); doClose(); }}
          disabled={isSaving}
        >
          <Pencil className="h-3 w-3" />
          PDF
        </Button>
      )}
      {onEditDepositPdf && canSignAsCashier && (isDeposit || notification.type === 'payout') && !isRuleRequest && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs"
          onClick={() => { onEditDepositPdf(notification); doClose(); }}
          disabled={isSaving}
        >
          <Pencil className="h-3 w-3" />
          Кассир
        </Button>
      )}
      {isRuleRequest && onApproveRuleRequest && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs border-green-500/50 text-green-600 hover:text-green-700 hover:bg-green-500/10"
          onClick={() => { onApproveRuleRequest(notification); doClose(); }}
          disabled={isSaving}
        >
          {isSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
          Подтвердить
        </Button>
      )}
      {isRuleRequest && onRejectRuleRequest && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs border-destructive/50 text-destructive hover:bg-destructive/10"
          onClick={() => { onRejectRuleRequest(notification); doClose(); }}
          disabled={isSaving}
        >
          <X className="h-3 w-3" />
          Отклонить
        </Button>
      )}
      {imagesSkipped && payoutUrl && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1 h-8 px-2.5 text-xs border-yellow-500/50 text-yellow-600 hover:text-yellow-700 hover:bg-yellow-500/10"
          onClick={() => { window.open(payoutUrl, '_blank'); doClose(); }}
        >
          <ImagePlus className="h-3 w-3" />
          Добавить
        </Button>
      )}
      {(pdfPath || transactionId) && (
        <Button
          variant="default"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs"
          onClick={() => { handleDownloadPdf(); doClose(); }}
          disabled={isDownloading}
        >
          {isDownloading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
          {isDownloading ? '...' : 'PDF'}
        </Button>
      )}
      {onArchive && !isArchived && (pdfPath || transactionId) && (
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5 h-8 px-2.5 text-xs border-amber-500/50 text-amber-500 hover:bg-amber-500/10"
          onClick={() => { onArchive(notification); doClose(); }}
        >
          <Archive className="h-3 w-3" />
          В архив
        </Button>
      )}
    </>
  );

  return (
    <>
    <div
      className="relative w-full min-w-0 max-w-full touch-pan-y overflow-hidden overscroll-contain rounded-xl bg-card"
    >
      <div
        className="absolute right-0 top-0 bottom-0 flex max-w-full overflow-hidden rounded-r-xl sm:hidden"
        style={{ width: `${SWIPE_MAX}px` }}
      >
        {onEditDepositDetails && isDeposit && !isRuleRequest && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-violet-600 active:bg-violet-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onEditDepositDetails(notification); doClose(); }}
            disabled={isSaving}
            title={pdfPath?.split('/').pop() || 'Изменить суммы и валюты в PDF'}
          >
            <Pencil className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">PDF</span>
          </button>
        )}
        {onChangeDepartment && notification.type === 'payout' && !isRuleRequest && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-violet-600 active:bg-violet-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onChangeDepartment(notification); doClose(); }}
            disabled={isSaving}
          >
            <Pencil className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">PDF</span>
          </button>
        )}
        {onEditDepositPdf && canSignAsCashier && (isDeposit || notification.type === 'payout') && !isRuleRequest && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-violet-600 active:bg-violet-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onEditDepositPdf(notification); doClose(); }}
            disabled={isSaving}
          >
            <Pencil className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">Кассир</span>
          </button>
        )}
        {isRuleRequest && onApproveRuleRequest && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-green-600 active:bg-green-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onApproveRuleRequest(notification); doClose(); }}
            disabled={isSaving}
          >
            {isSaving ? <Loader2 className="h-5 w-5 animate-spin" /> : <Check className="h-5 w-5" />}
            <span className="text-[11px] font-medium leading-none">Да</span>
          </button>
        )}
        {isRuleRequest && onRejectRuleRequest && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-red-600 active:bg-red-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onRejectRuleRequest(notification); doClose(); }}
            disabled={isSaving}
          >
            <X className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">Нет</span>
          </button>
        )}
        {imagesSkipped && payoutUrl && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-amber-500 active:bg-amber-600"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { window.open(payoutUrl, '_blank'); doClose(); }}
          >
            <ImagePlus className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">Добавить</span>
          </button>
        )}
        {(pdfPath || transactionId) && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-slate-600 active:bg-slate-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { handleDownloadPdf(); doClose(); }}
            disabled={isDownloading}
          >
            {isDownloading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Download className="h-5 w-5" />}
            <span className="text-[11px] font-medium leading-none">PDF</span>
          </button>
        )}
        {onArchive && !isArchived && (pdfPath || transactionId) && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-amber-600 active:bg-amber-700"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onArchive(notification); doClose(); }}
          >
            <Archive className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">Архив</span>
          </button>
        )}
        {!notification.is_read && (
          <button
            className="flex flex-col items-center justify-center gap-1 text-white bg-indigo-500 active:bg-indigo-600"
            style={{ width: `${BTN_W}px` }}
            onClick={() => { onMarkAsRead(notification.id); doClose(); }}
          >
            <Check className="h-5 w-5" />
            <span className="text-[11px] font-medium leading-none">Прочит.</span>
          </button>
        )}
        <button
          className="flex flex-col items-center justify-center gap-1 text-white bg-red-600 active:bg-red-700"
          style={{ width: `${BTN_W}px` }}
          onClick={() => { onDelete(notification.id); doClose(); }}
        >
          <Trash2 className="h-5 w-5" />
          <span className="text-[11px] font-medium leading-none">Удалить</span>
        </button>
      </div>

      {/* Main card — slides left on swipe */}
      <div
        className={cn(
          'p-4 rounded-xl border transition-colors duration-200 hover:shadow-md bg-card',
          selected
            ? 'border-primary ring-2 ring-primary/30'
            : attachmentsAdded && imagesSkipped ? 'border-destructive/70 bg-destructive/5 border-l-4 border-l-destructive'
            : !notification.is_read ? 'border-primary/40 border-l-4 border-l-primary' : 'border-border'
        )}
        style={{
          transform: `translateX(-${swipeOffset}px)`,
          transition: isDragging.current ? 'none' : 'transform 180ms ease-out',
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      >
        {/* Top row: name + unread dot | amount+currency + delete */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0">
            <Checkbox
              checked={selected}
              onCheckedChange={(checked) => onSelectedChange?.(notification.id, checked === true)}
              onClick={(event) => event.stopPropagation()}
              aria-label="Выбрать уведомление"
              className="mt-0.5 shrink-0"
            />
            {!notification.is_read && (
              <div className="w-2.5 h-2.5 rounded-full bg-primary flex-shrink-0 mt-1.5" />
            )}
            <div className="min-w-0">
              <p className="font-semibold text-foreground truncate leading-snug">
                {isRuleRequest ? notification.title : issuedTo || notification.title}
              </p>
              {isRuleRequest ? (
                <p className="text-sm text-muted-foreground mt-0.5 truncate leading-snug">
                  {[String(notification.metadata?.requester_name || '').trim(), requestedTerms].filter(Boolean).join(' — ') || notification.message}
                </p>
              ) : departmentName && (
                <p className="text-sm text-muted-foreground mt-0.5 truncate leading-snug">
                  {departmentName}
                </p>
              )}
              {isDeposit && (
                <p className="text-xs text-muted-foreground mt-1">
                  Квитанций в PDF: {receiptCount}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            {amount != null && currency && (
              <span className="font-bold text-primary text-base whitespace-nowrap">
                {amount} {currency}
              </span>
            )}
            <Button variant="ghost" size="icon"
              className="hidden sm:inline-flex h-7 w-7 text-destructive hover:text-destructive"
              onClick={() => onDelete(notification.id)} title="Удалить">
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {/* Bottom row: date | action buttons (desktop only) */}
        <div className="flex items-end justify-between mt-3 gap-2">
          <p className="flex items-center gap-3 text-xs text-muted-foreground flex-shrink-0">
            {format(new Date(notification.created_at), 'dd.MM.yyyy HH:mm')}
            {attachmentsAdded && <span className="font-medium text-destructive">Чек: {addedReceiptCount}</span>}
          </p>
          {/* Desktop buttons — hidden on mobile (use swipe instead) */}
          <div className="hidden sm:flex items-center gap-1.5 flex-wrap justify-end">
            {actionButtons}
          </div>
        </div>
      </div>
    </div>

    </>
  );
};

export const NotificationsPage = () => {
  const {
    notifications,
    unreadCount,
    isLoading,
    notificationsError,
    markAsRead,
    markAsUnread,
    deleteNotification,
    refetch: refetchNotifications,
    pushPermission,
    hasPushSubscription,
    enablePushNotifications,
  } = useNotifications();

  const { user } = useAuth();
  const { toast } = useToast();
  const { categories } = useSupabaseCategories();

  const [searchText, setSearchText] = useState('');
  const [showSearchFilters, setShowSearchFilters] = useState(false);
  const [searchDate, setSearchDate] = useState('');
  const [searchYear, setSearchYear] = useState('all');
  const [searchDepartment, setSearchDepartment] = useState('all');
  const [searchCurrency, setSearchCurrency] = useState('all');
  const [searchFolder, setSearchFolder] = useState('all');
  const [activeTab, setActiveTab] = useState<'all' | 'income' | 'no_photos' | 'extension'>('all');
  const [expandedNotificationYears, setExpandedNotificationYears] = useState<Set<string>>(new Set());
  const [deptMap, setDeptMap] = useState<Record<string, string>>({});
  const [fallbackToken, setFallbackToken] = useState<string | undefined>();
  const [savingId, setSavingId] = useState<string | null>(null);
  const [swipedId, setSwipedId] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<Notification | null>(null);
  const [departmentTarget, setDepartmentTarget] = useState<Notification | null>(null);
  const [selectedDepartment, setSelectedDepartment] = useState('');
  const [allowAmountEditOnReceiptUpload, setAllowAmountEditOnReceiptUpload] = useState(true);
  const [depositPdfTarget, setDepositPdfTarget] = useState<Notification | null>(null);
  const [depositDetailsTarget, setDepositDetailsTarget] = useState<Notification | null>(null);
  const [depositReceiptDrafts, setDepositReceiptDrafts] = useState<Array<{ amount: string; currency: DepositCurrency; customCurrency: string }>>([]);
  const [selectedReceiptIndex, setSelectedReceiptIndex] = useState('0');
  const [cashierName, setCashierName] = useState('');
  const [signAllDepositReceipts, setSignAllDepositReceipts] = useState(false);
  const cashierSignatureRef = useRef<HTMLCanvasElement | null>(null);
  const drawingCashierSignature = useRef(false);
  const [downloadingArchive, setDownloadingArchive] = useState<string | null>(null);
  const [expandedArchiveGroups, setExpandedArchiveGroups] = useState<Set<string>>(new Set());
  const [expandedArchiveYears, setExpandedArchiveYears] = useState<Set<string>>(new Set());
  const [selectedArchiveIds, setSelectedArchiveIds] = useState<Set<string>>(new Set());
  const [selectedNotificationIds, setSelectedNotificationIds] = useState<Set<string>>(new Set());
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [isRestoringPdfs, setIsRestoringPdfs] = useState(false);

  // The year picker controls the financial dashboard. Notifications and their
  // PDF archive are a complete document history and must not disappear when a
  // different accounting year is selected.
  const yearFilteredNotifications = notifications;
  const selectedNotifications = yearFilteredNotifications.filter(notification => selectedNotificationIds.has(notification.id));

  const toggleNotificationSelection = (id: string, selected: boolean) => {
    setSelectedNotificationIds(previous => {
      const next = new Set(previous);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const clearSelection = () => setSelectedNotificationIds(new Set());

  const selectedNotificationText = () => selectedNotifications
    .map(notification => {
      const metadata = notification.metadata || {};
      const name = String(metadata.issued_to || notification.title || 'Уведомление');
      const amount = metadata.amount != null ? ` — ${metadata.amount} ${metadata.currency || ''}`.trimEnd() : '';
      const createdAt = format(new Date(notification.created_at), 'dd.MM.yyyy HH:mm');
      return `${name}${amount} (${createdAt})`;
    })
    .join('\n');

  const handleBulkMarkAsRead = async () => {
    await Promise.all(selectedNotifications.filter(notification => !notification.is_read).map(notification => markAsRead(notification.id)));
    clearSelection();
  };

  const handleBulkMarkAsUnread = async () => {
    await Promise.all(selectedNotifications.filter(notification => notification.is_read).map(notification => markAsUnread(notification.id)));
    clearSelection();
  };

  const handleCopySelected = async () => {
    try {
      await navigator.clipboard.writeText(selectedNotificationText());
      toast({ title: 'Скопировано', description: `Уведомлений: ${selectedNotifications.length}` });
    } catch {
      toast({ title: 'Не удалось скопировать', variant: 'destructive' });
    }
  };

  const handleShareSelected = async () => {
    try {
      const text = selectedNotificationText();
      if (navigator.share) {
        await navigator.share({ title: 'Уведомления', text });
      } else {
        await navigator.clipboard.writeText(text);
        toast({ title: 'Скопировано', description: 'Передайте текст удобным способом.' });
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      toast({ title: 'Не удалось передать', variant: 'destructive' });
    }
  };

  const handleBulkDelete = async () => {
    setIsBulkDeleting(true);
    try {
      await Promise.all(selectedNotifications.map(notification => deleteNotification(notification.id)));
      toast({ title: 'Уведомления удалены', description: `Удалено: ${selectedNotifications.length}` });
      clearSelection();
    } finally {
      setIsBulkDeleting(false);
    }
  };

  const restorePdfNotifications = async () => {
    setIsRestoringPdfs(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session?.access_token) {
        throw new Error('Сессия истекла. Войдите в аккаунт заново и повторите восстановление.');
      }
      const userId = sessionData.session.user.id;
      // The archive is the durable index for historical PDFs.  Recover cards
      // directly from it instead of invoking an Edge Function: installed PWAs
      // can otherwise lose the POST response at the gateway before CORS headers
      // are returned. Files are not copied or modified here.
      const [{ data: archiveEntries, error: archiveError }, { data: existing, error: existingError }] = await Promise.all([
        (supabase as any).from('pdf_archive_entries')
          .select('source_pdf_path, type, amount, currency, department_name, basis, issued_to, document_date')
          .eq('user_id', userId)
          .not('source_pdf_path', 'is', null),
        supabase.from('notifications').select('id, metadata').eq('user_id', userId),
      ]);
      if (archiveError) throw archiveError;
      if (existingError) throw existingError;

      const knownPaths = new Set((existing || []).flatMap(({ metadata }) => {
        const value = metadata as Record<string, unknown> | null;
        return [value?.pdf_path, value?.source_pdf_path].filter((path): path is string => typeof path === 'string');
      }));
      const byPath = new Map<string, any[]>();
      for (const entry of archiveEntries || []) {
        const path = String(entry.source_pdf_path || '');
        if (!path) continue;
        byPath.set(path, [...(byPath.get(path) || []), entry]);
      }

      // Older recovery versions omitted archive metadata. Repair those cards
      // in place, preserving their IDs, read state, and other metadata.
      let repaired = 0;
      for (const notification of existing || []) {
        const metadata = notification.metadata as Record<string, unknown> | null;
        if (metadata?.recovered_source !== 'archive' || metadata.archived_at) continue;
        const entries = byPath.get(String(metadata.pdf_path || ''));
        if (!entries?.length) continue;
        const archive = entries[0];
        const documentDate = String(archive.document_date || '');
        const { error } = await supabase.from('notifications').update({ metadata: {
          ...metadata,
          archived_at: String(metadata.recovered_at || new Date().toISOString()),
          archive_type: archive.type === 'income' ? 'income' : 'expense',
          archive_year: /^\d{4}-/.test(documentDate) ? Number(documentDate.slice(0, 4)) : new Date().getFullYear(),
        } as any }).eq('id', notification.id).eq('user_id', userId);
        if (error) throw error;
        repaired++;
      }

      const recovered = [...byPath.entries()].filter(([pdfPath]) => !knownPaths.has(pdfPath)).map(([pdfPath, entries]) => {
        const archive = entries[0];
        const receipts = entries.map(entry => ({
          amount: entry.amount,
          currency: entry.currency,
          department_name: entry.department_name,
          basis: entry.basis,
          issued_to: entry.issued_to,
          date: entry.document_date,
          pdf_path: pdfPath,
        }));
        return {
          user_id: userId,
          // Keep historical PDFs in their real calendar year/month instead of
          // placing every recovered card on the day the recovery was run.
          created_at: /^\d{4}-\d{2}-\d{2}$/.test(String(archive.document_date || ''))
            ? `${archive.document_date}T12:00:00.000Z`
            : new Date().toISOString(),
          title: archive.type === 'income' ? 'Восстановленный приходный ордер' : 'Восстановленный расходный ордер',
          message: archive.issued_to ? `PDF восстановлен: ${archive.issued_to}` : 'PDF восстановлен из архива.',
          type: archive.type === 'income' ? 'deposit' : 'payout',
          is_read: false,
          metadata: {
            pdf_path: pdfPath,
            file_name: pdfPath.split('/').pop() || 'document.pdf',
            images_skipped: true,
            recovered_at: new Date().toISOString(),
            recovered_source: 'archive',
            archived_at: new Date().toISOString(),
            archive_type: archive.type === 'income' ? 'income' : 'expense',
            archive_year: /^\d{4}-/.test(String(archive.document_date || '')) ? Number(String(archive.document_date).slice(0, 4)) : new Date().getFullYear(),
            amount: archive.amount,
            currency: archive.currency,
            department_name: archive.department_name,
            basis: archive.basis,
            issued_to: archive.issued_to,
            document_date: archive.document_date,
            ...(receipts.length > 1 ? { receipts } : {}),
          },
        };
      });

      for (let offset = 0; offset < recovered.length; offset += 250) {
        const { error } = await supabase.from('notifications').insert(recovered.slice(offset, offset + 250) as any);
        if (error) throw error;
      }
      await refetchNotifications();
      toast({
        title: recovered.length || repaired ? 'PDF-уведомления восстановлены' : 'Новых PDF для восстановления нет',
        description: recovered.length || repaired
          ? `Добавлено уведомлений: ${recovered.length}; возвращено в архив: ${repaired}.`
          : 'Все архивные PDF уже имеют уведомления.',
      });
    } catch (error) {
      toast({ title: 'Не удалось восстановить PDF', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
    } finally {
      setIsRestoringPdfs(false);
    }
  };

  const depositReceipts = depositPdfTarget && Array.isArray(depositPdfTarget.metadata?.receipts)
    ? depositPdfTarget.metadata.receipts as Array<Record<string, unknown>>
    : depositPdfTarget
      ? [{
          issued_to: depositPdfTarget.metadata?.issued_to,
          amount: depositPdfTarget.metadata?.amount,
          currency: depositPdfTarget.metadata?.currency,
          date: depositPdfTarget.metadata?.date,
        }]
      : [];

  const depositDetailsReceipts = depositDetailsTarget && Array.isArray(depositDetailsTarget.metadata?.receipts)
    ? depositDetailsTarget.metadata.receipts as Array<Record<string, unknown>>
    : depositDetailsTarget
      ? [depositDetailsTarget.metadata || {}]
      : [];

  const openDepositDetailsEditor = (notification: Notification) => {
    const metadata = notification.metadata || {};
    const receipts = Array.isArray(metadata.receipts) && metadata.receipts.length > 0
      ? metadata.receipts as Array<Record<string, unknown>>
      : [metadata as Record<string, unknown>];
    setDepositDetailsTarget(notification);
    setDepositReceiptDrafts(receipts.map(receipt => {
      const rawCurrency = String(receipt.currency || metadata.currency || 'PLN').toUpperCase();
      const currency: DepositCurrency = ['PLN', 'USD', 'EUR', 'UAH', 'OTHER'].includes(rawCurrency)
        ? rawCurrency as DepositCurrency
        : 'OTHER';
      return {
        amount: String(receipt.amount ?? metadata.amount ?? ''),
        currency,
        customCurrency: String(receipt.custom_currency || receipt.customCurrency || (currency === 'OTHER' ? rawCurrency : '') || ''),
      };
    }));
  };

  const updateDepositReceiptDraft = (index: number, patch: Partial<{ amount: string; currency: DepositCurrency; customCurrency: string }>) => {
    setDepositReceiptDrafts(current => current.map((receipt, receiptIndex) => receiptIndex === index ? { ...receipt, ...patch } : receipt));
  };

  const clearCashierSignature = () => {
    const canvas = cashierSignatureRef.current;
    canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  };

  const fillCashierFromProfile = async () => {
    try {
      // Read the account again so a profile edited on another device is used
      // without requiring the user to restart the application.
      const { data, error } = await supabase.auth.getUser();
      if (error) throw error;
      const profile = data.user || user;
      const name = String(profile?.user_metadata?.display_name || profile?.email || '').trim();
      const signature = String(profile?.user_metadata?.signature || '');
      if (!name || !signature) {
        toast({
          title: 'Нет сохранённой подписи',
          description: 'Добавьте имя и подпись в настройках профиля, затем сохраните профиль.',
          variant: 'destructive',
        });
        return;
      }

      setCashierName(name);
      const canvas = cashierSignatureRef.current;
      const context = canvas?.getContext('2d');
      if (!canvas || !context) return;
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('Не удалось загрузить сохранённую подпись'));
        image.src = signature;
      });
      context.clearRect(0, 0, canvas.width, canvas.height);
      const padding = 16;
      const scale = Math.min((canvas.width - padding * 2) / image.width, (canvas.height - padding * 2) / image.height, 1);
      const width = image.width * scale;
      const height = image.height * scale;
      context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
    } catch (error) {
      toast({
        title: 'Не удалось добавить подпись',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  };

  const cashierPointer = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) * event.currentTarget.width / rect.width,
      y: (event.clientY - rect.top) * event.currentTarget.height / rect.height,
    };
  };

  const startCashierSignature = (event: React.PointerEvent<HTMLCanvasElement>) => {
    drawingCashierSignature.current = true;
    const point = cashierPointer(event);
    const context = event.currentTarget.getContext('2d');
    context?.beginPath();
    context?.moveTo(point.x, point.y);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const drawCashierSignature = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingCashierSignature.current) return;
    const context = event.currentTarget.getContext('2d');
    if (!context) return;
    const point = cashierPointer(event);
    context.strokeStyle = '#111827';
    context.lineWidth = 3;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.lineTo(point.x, point.y);
    context.stroke();
  };

  const openDepositPdfEditor = (notification: Notification) => {
    const receipts = Array.isArray(notification.metadata?.receipts)
      ? notification.metadata.receipts as Array<Record<string, unknown>>
      : [];
    setDepositPdfTarget(notification);
    setSelectedReceiptIndex('0');
    setCashierName(String(receipts[0]?.cashier || notification.metadata?.cashier || ''));
    setSignAllDepositReceipts(false);
    requestAnimationFrame(clearCashierSignature);
  };

  const saveDepositDetails = async () => {
    if (!depositDetailsTarget) return;
    const parsed = depositReceiptDrafts.map((draft, index) => ({
      ...draft,
      amount: Number(draft.amount.replace(',', '.')),
      index,
    }));
    if (parsed.some(receipt => !Number.isFinite(receipt.amount) || receipt.amount <= 0 || (receipt.currency === 'OTHER' && !receipt.customCurrency.trim()))) {
      toast({ title: 'Проверьте суммы и валюты', description: 'Сумма должна быть больше нуля; для другой валюты укажите её название.', variant: 'destructive' });
      return;
    }

    const target = depositDetailsTarget;
    const metadata = target.metadata || {};
    const originalReceipts = Array.isArray(metadata.receipts) && metadata.receipts.length > 0
      ? metadata.receipts as Array<Record<string, unknown>>
      : [metadata as Record<string, unknown>];
    const receipts = originalReceipts.map((receipt, index) => {
      const next = parsed[index];
      const visibleCurrency = next.currency === 'OTHER' ? next.customCurrency.trim() : next.currency;
      return {
        ...receipt,
        amount: next.amount,
        currency: next.currency,
        custom_currency: next.currency === 'OTHER' ? next.customCurrency.trim() : null,
        customCurrency: next.currency === 'OTHER' ? next.customCurrency.trim() : '',
        amount_in_words: amountInPolishWords(next.amount, next.currency, next.customCurrency.trim()),
        display_currency: visibleCurrency,
      };
    });

    setSavingId(target.id);
    try {
      const pdfPath = String(metadata.pdf_path || '');
      if (!pdfPath) throw new Error('PDF не найден');
      const supabaseUrl = (supabase as any).supabaseUrl as string;
      const supabaseKey = (supabase as any).supabaseKey as string;
      const edgeHeaders = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
      const originalBytes = new Uint8Array(await (await downloadProtectedPdf(
        supabaseUrl, supabaseKey, pdfPath, target.user_id,
      )).arrayBuffer());
      const { PDFDocument, rgb } = await import('pdf-lib');
      const pdfDoc = await PDFDocument.load(originalBytes);
      pdfDoc.registerFontkit(fontkit);
      const fontBytes = Uint8Array.from(atob(ROBOTO_FONT_BASE64), character => character.charCodeAt(0));
      const font = await pdfDoc.embedFont(fontBytes);
      const isMultiReceiptLayout = Array.isArray(metadata.receipts);

      receipts.forEach((receipt, index) => {
        const pageIndex = Number.isFinite(Number(receipt.page_index)) ? Number(receipt.page_index) : Math.floor(index / 2);
        if (pageIndex >= pdfDoc.getPageCount()) throw new Error('Квитанция не найдена в PDF');
        const page = pdfDoc.getPage(pageIndex);
        const { width, height } = page.getSize();
        const mmX = width / 210;
        const mmY = height / 297;
        const offset = Number(receipt.offset_y_mm) || (isMultiReceiptLayout ? (index % 2 === 0 ? 10 : 153) : 10);
        const amountText = `${Number(receipt.amount).toFixed(2)} ${String(receipt.display_currency || receipt.currency)}`;
        const amountFontSize = 9.5;
        const amountWidth = font.widthOfTextAtSize(amountText, amountFontSize);
        // Only repaint the value cells. Table lines, dates, names and signatures remain intact.
        page.drawRectangle({ x: 13 * mmX, y: height - (offset + 28.5) * mmY, width: 91 * mmX, height: 6.5 * mmY, color: rgb(1, 1, 1) });
        page.drawText(amountText, { font, size: amountFontSize, x: 58.5 * mmX - amountWidth / 2, y: height - (offset + 27) * mmY, color: rgb(0, 0, 0) });
        const words = String(receipt.amount_in_words || '');
        let wordsSize = 10;
        const wordsWidth = 145 * mmX;
        while (font.widthOfTextAtSize(words, wordsSize) > wordsWidth && wordsSize > 6) wordsSize -= 0.25;
        page.drawRectangle({ x: 49 * mmX, y: height - (offset + 49) * mmY, width: 147 * mmX, height: 5.8 * mmY, color: rgb(1, 1, 1) });
        page.drawText(words, { font, size: wordsSize, x: 49 * mmX, y: height - (offset + 48) * mmY, color: rgb(0, 0, 0) });
      });

      const token = String(metadata.link_token || fallbackToken || '');
      if (!token) throw new Error('Не найден ключ для обновления PDF');
      const uploadParams = new URLSearchParams({ action: 'upload-url', filePath: pdfPath, token });
      const uploadResponse = await fetch(`${supabaseUrl}/functions/v1/upload-payout-pdf?${uploadParams}`, { headers: edgeHeaders });
      const uploadResult = await uploadResponse.json();
      if (!uploadResponse.ok) throw new Error(uploadResult.error || 'Не удалось получить доступ для сохранения PDF');
      await uploadPdfToSignedTarget(uploadResult, new Blob([await pdfDoc.save() as BlobPart], { type: 'application/pdf' }));

      const first = receipts[0];
      const updatedMetadata = {
        ...metadata,
        receipts,
        amount: first.amount,
        currency: first.currency,
        custom_currency: first.custom_currency,
        amount_in_words: first.amount_in_words,
      };
      const { error: notificationError } = await supabase.from('notifications').update({ metadata: updatedMetadata }).eq('id', target.id);
      if (notificationError) throw notificationError;

      if (metadata.archived_at) {
        await Promise.all(receipts.map((receipt, index) => (supabase as any)
          .from('pdf_archive_entries')
          .update({ amount: receipt.amount, currency: receipt.currency })
          .eq('source_notification_id', target.id)
          .eq('receipt_index', index)));
      }
      setDepositDetailsTarget(null);
      await refetchNotifications();
      toast({ title: 'PDF обновлён', description: receipts.length > 1 ? `Исправлено квитанций: ${receipts.length}` : 'Сумма и валюта сохранены.' });
    } catch (error) {
      console.error('Failed to update deposit receipt details:', error);
      toast({ title: 'Не удалось обновить PDF', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
    } finally {
      setSavingId(null);
    }
  };

  const savePayoutCashierPdf = async (clearSignature = false) => {
    if (!depositPdfTarget || (!clearSignature && !cashierName.trim())) return;
    const cashierNameToSave = cashierName.trim();
    const rawCashierSignatureDataUrl = !clearSignature && cashierSignatureRef.current
      ? cashierSignatureRef.current.toDataURL('image/png')
      : null;
    const cashierSignatureDataUrl = rawCashierSignatureDataUrl
      ? await cropSignatureDataUrl(rawCashierSignatureDataUrl)
      : null;
    const meta = depositPdfTarget.metadata || {};
    const pdfPath = String(meta.pdf_path || '');
    if (!pdfPath) throw new Error('PDF не найден');

    const supabaseUrl = (supabase as any).supabaseUrl as string;
    const supabaseKey = (supabase as any).supabaseKey as string;
    const edgeHeaders = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
    const originalBytes = new Uint8Array(await (await downloadProtectedPdf(
      supabaseUrl, supabaseKey, pdfPath, depositPdfTarget.user_id,
    )).arrayBuffer());
    const [{ PDFDocument, rgb }, pdfjsLib] = await Promise.all([import('pdf-lib'), import('pdfjs-dist')]);
    const pdfDoc = await PDFDocument.load(originalBytes);
    pdfDoc.registerFontkit(fontkit);
    const cashierFontBytes = Uint8Array.from(atob(ROBOTO_FONT_BASE64), character => character.charCodeAt(0));
    const cashierFont = await pdfDoc.embedFont(cashierFontBytes);
    const page = pdfDoc.getPage(0);
    const { width: pageWidth, height: pageHeight } = page.getSize();
    const mmX = pageWidth / 210;
    const mmY = pageHeight / 297;
    // Locate the cashier row(s) already present in the generated payout PDF.
    // Older PDFs may contain a duplicate row from the previous implementation.
    const cashierLabels: Array<{ x: number; y: number }> = [];
    try {
      const sourcePdf = await pdfjsLib.getDocument({ data: originalBytes.slice() }).promise;
      const textContent = await (await sourcePdf.getPage(1)).getTextContent();
      textContent.items.forEach((item: any) => {
        const label = String(item.str || '').toLocaleLowerCase('pl').replace(/\s+/g, ' ').trim();
        if (/^(kasjer|кассир|cashier)\s*:?$/.test(label)) {
          const labelY = Number(item.transform?.[5]);
          const labelX = Number(item.transform?.[4]);
          if (Number.isFinite(labelY) && !cashierLabels.some(position => Math.abs(position.y - labelY) < 2)) {
            cashierLabels.push({ x: labelX, y: labelY });
          }
        }
      });
      await sourcePdf.destroy();
    } catch (error) {
      console.warn('Could not locate cashier row in payout PDF:', error);
    }

    // Client-generated payout PDFs can have no readable text layer. Their
    // cashier row is fixed at 180 mm from the top of the A4 page.
    if (cashierLabels.length === 0) {
      cashierLabels.push({ x: 0, y: pageHeight - (180 + 8) * mmY });
    }

    // Orders made from a protocol excerpt use the same page size but a wider,
    // point-based cashier field.  Do not repaint it with the public-link
    // layout: that left old borders visible and placed the signature on top.
    // Orders created from Protocols carry the generated protocol-document ID.
    // Older orders did not always retain source_protocol_id in notification
    // metadata, which made them fall back to the public-link layout and left
    // the original (wider) cashier table visible above the new one.
    // The source label of protocol orders starts at 66 pt; ordinary payout
    // labels start near 60 pt. Reading the original row makes signing robust
    // even when old notification metadata lacks the protocol identifiers.
    const originalCashierLabel = cashierLabels.reduce((highest, label) => label.y > highest.y ? label : highest);
    const isProtocolExpenseOrder = Boolean(meta.source_protocol_id || meta.protocol_document_id || originalCashierLabel.x >= 64);
    const rowX = isProtocolExpenseOrder ? 58 : 20 * mmX;
    const rowWidth = isProtocolExpenseOrder ? pageWidth - 116 : 155 * mmX;
    // Public payout PDFs use a 38 mm high signature row. Keep the exact same
    // height and 60/40 split as the recipient row, otherwise a signed cashier
    // block leaves the original border visible or shifts its divider.
    const rowHeight = isProtocolExpenseOrder ? 70 : 38 * mmY;
    const dividerX = rowX + rowWidth * 0.6;
    // The first (highest) matching label belongs to the original form. Older
    // saves could add a second lower cashier block, so it must not become the
    // new drawing target.
    const cashierLabelY = originalCashierLabel.y;
    const rowTop = cashierLabelY + (isProtocolExpenseOrder ? 18 : 8 * mmY);
    const rowBottom = rowTop - rowHeight;

    // A legacy signer drew the public-link cashier field a few millimetres
    // above the protocol field. It has no separate text label to discover,
    // so erase the whole free gap below the recipient signature before
    // drawing the canonical protocol cashier row again.
    if (isProtocolExpenseOrder) {
      page.drawRectangle({
        x: rowX - 18,
        y: rowBottom - 4,
        width: rowWidth + 36,
        height: rowHeight + 20,
        color: rgb(1, 1, 1),
      });
    }

    // Earlier signer versions occasionally left a duplicate lower border.
    // The regular payout has no content below the cashier box, so clear that
    // legacy area before drawing the canonical single cashier row.
    if (!isProtocolExpenseOrder) {
      page.drawRectangle({
        x: rowX - 2 * mmX,
        y: rowBottom - 28 * mmY,
        width: rowWidth + 4 * mmX,
        height: 28 * mmY,
        color: rgb(1, 1, 1),
      });
    }

    cashierLabels.forEach(({ y: labelY }) => {
      // Remove both the canonical row and the old public-link row. This also
      // repairs PDFs already signed before protocol orders were recognized.
      const existingTop = labelY + Math.max(18, 8 * mmY);
      const legacyRowX = 20 * mmX;
      const legacyRowWidth = 155 * mmX;
      const legacyRowHeight = 38 * mmY;
      const clearX = Math.min(rowX, legacyRowX) - 2 * mmX;
      const clearRight = Math.max(rowX + rowWidth, legacyRowX + legacyRowWidth) + 2 * mmX;
      const clearBottom = labelY + Math.min(18 - rowHeight, 8 * mmY - legacyRowHeight) - 2 * mmY;
      page.drawRectangle({
        x: clearX,
        y: clearBottom,
        width: clearRight - clearX,
        height: existingTop - clearBottom,
        color: rgb(1, 1, 1),
      });
    });
    page.drawRectangle({ x: rowX, y: rowBottom, width: rowWidth, height: rowHeight, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
    page.drawLine({ start: { x: dividerX, y: rowBottom }, end: { x: dividerX, y: rowTop }, thickness: 0.5, color: rgb(0, 0, 0) });
    page.drawText('Kasjer:', { font: cashierFont, x: rowX + 3 * mmX, y: rowBottom + rowHeight - 8 * mmY, size: 9 });
    page.drawText('Podpis kasjera:', { font: cashierFont, x: dividerX + 3 * mmX, y: rowBottom + rowHeight - 8 * mmY, size: 9 });
    if (!clearSignature) {
      page.drawText(cashierNameToSave, { font: cashierFont, x: rowX + 3 * mmX, y: rowBottom + 9 * mmY, size: 9, maxWidth: dividerX - rowX - 6 * mmX });
      if (cashierSignatureDataUrl) {
        const cashierImage = await pdfDoc.embedPng(cashierSignatureDataUrl);
        const availableWidth = rowX + rowWidth - dividerX - 6 * mmX;
        const availableHeight = rowHeight - 11 * mmY;
        const scale = Math.min(availableWidth / cashierImage.width, availableHeight / cashierImage.height);
        const signatureWidth = cashierImage.width * scale;
        const signatureHeight = cashierImage.height * scale;
        page.drawImage(cashierImage, {
          x: dividerX + (rowX + rowWidth - dividerX - signatureWidth) / 2,
          y: rowBottom + 2 * mmY + (availableHeight - signatureHeight) / 2,
          width: signatureWidth,
          height: signatureHeight,
        });
      }
    }

    const token = String(meta.link_token || fallbackToken || '');
    if (!token) throw new Error('Не найден ключ для обновления PDF');
    const uploadParams = new URLSearchParams({ action: 'upload-url', filePath: pdfPath, token });
    const uploadResponse = await fetch(`${supabaseUrl}/functions/v1/upload-payout-pdf?${uploadParams}`, { headers: edgeHeaders });
    const uploadResult = await uploadResponse.json();
    if (!uploadResponse.ok) throw new Error(uploadResult.error || 'Не удалось получить доступ для сохранения PDF');
    await uploadPdfToSignedTarget(uploadResult, new Blob([await pdfDoc.save() as BlobPart], { type: 'application/pdf' }));

    const updatedMetadata = clearSignature
      ? { ...meta, cashier: null, cashier_signed: false }
      : { ...meta, cashier: cashierNameToSave, cashier_signed: true };
    const { error: notificationError } = await supabase.from('notifications').update({ metadata: updatedMetadata }).eq('id', depositPdfTarget.id);
    if (notificationError) throw notificationError;
    const transactionId = String(meta.transaction_id || '');
    if (transactionId) {
      const { error: transactionError } = await supabase.from('transactions').update({ cashier_name: clearSignature ? null : cashierNameToSave }).eq('id', transactionId);
      if (transactionError) console.warn('Linked transaction cashier was not updated:', transactionError);
    }
  };

  const saveDepositPdf = async (clearSignature = false) => {
    if (!depositPdfTarget || (!clearSignature && !cashierName.trim())) return;
    const cashierNameToSave = cashierName.trim();
    const rawCashierSignatureDataUrl = !clearSignature && cashierSignatureRef.current
      ? cashierSignatureRef.current.toDataURL('image/png')
      : null;
    const cashierSignatureDataUrl = rawCashierSignatureDataUrl
      ? await cropSignatureDataUrl(rawCashierSignatureDataUrl)
      : null;
    if (depositPdfTarget.type === 'payout') {
      setSavingId(depositPdfTarget.id);
      try {
        await savePayoutCashierPdf(clearSignature);
        setDepositPdfTarget(null);
        await refetchNotifications();
        toast({
          title: clearSignature ? 'Подпись отменена' : 'PDF обновлён',
          description: clearSignature ? 'Подпись кассира удалена из расходного ордера.' : 'Имя и подпись кассира сохранены в расходном ордере.',
        });
      } catch (error) {
        toast({ title: 'Не удалось обновить PDF', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
      } finally {
        setSavingId(null);
      }
      return;
    }
    const receiptIndex = Number(selectedReceiptIndex);
    const meta = depositPdfTarget.metadata || {};
    const pdfPath = String(meta.pdf_path || '');
    if (!pdfPath) return;

    setSavingId(depositPdfTarget.id);
    try {
      const supabaseUrl = (supabase as any).supabaseUrl as string;
      const supabaseKey = (supabase as any).supabaseKey as string;
      const edgeHeaders = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
      const originalBytes = new Uint8Array(await (await downloadProtectedPdf(
        supabaseUrl, supabaseKey, pdfPath, depositPdfTarget.user_id,
      )).arrayBuffer());
      const { PDFDocument } = await import('pdf-lib');
      const pdfDoc = await PDFDocument.load(originalBytes);
      const receiptIndexes = signAllDepositReceipts
        ? depositReceipts.map((_, index) => index)
        : [receiptIndex];
      const selectedLayout = depositReceipts[receiptIndex] || {};
      const selectedHeightMm = Number(selectedLayout.cashier_height_mm) || 12;

      // A single receipt uses the 20–190 mm cashier row visible in the PDF.
      // The older two-receipts-per-page layout has its own wider row.
      const isMultiReceiptLayout = Array.isArray(meta.receipts);
      const cashierRowLeftMm = isMultiReceiptLayout ? 12 : 20;
      const cashierRowWidthMm = isMultiReceiptLayout ? 186 : 170;
      const cashierDividerRatio = isMultiReceiptLayout ? 0.68 : 0.6;
      const area = document.createElement('canvas');
      area.width = Math.round(cashierRowWidthMm * 10);
      area.height = Math.round(selectedHeightMm * 10);
      const context = area.getContext('2d');
      if (!context) throw new Error('Не удалось подготовить область кассира');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, area.width, area.height);
      context.strokeStyle = '#111111';
      context.lineWidth = 3;
      context.strokeRect(1.5, 1.5, area.width - 3, area.height - 3);
      const signatureStart = Math.round(area.width * cashierDividerRatio);
      context.beginPath();
      context.moveTo(signatureStart, 0);
      context.lineTo(signatureStart, area.height);
      context.stroke();
      context.fillStyle = '#111111';
      context.font = '38px Arial, sans-serif';
      context.textBaseline = 'middle';
      context.fillText('Kasjer:', 14, area.height / 2);
      context.font = '36px Arial, sans-serif';
      if (!clearSignature) context.fillText(cashierNameToSave, 155, area.height / 2, signatureStart - 175);
      if (cashierSignatureDataUrl) {
        const signature = new Image();
        await new Promise<void>((resolve, reject) => {
          signature.onload = () => resolve();
          signature.onerror = () => reject(new Error('Не удалось прочитать подпись кассира'));
          signature.src = cashierSignatureDataUrl;
        });
        context.drawImage(
          signature,
          signatureStart + 12,
          8,
          area.width - signatureStart - 24,
          area.height - 16,
        );
      }
      const areaImage = await pdfDoc.embedPng(area.toDataURL('image/png'));
      receiptIndexes.forEach(index => {
        const receiptLayout = depositReceipts[index] || {};
        const pageIndex = Number.isFinite(Number(receiptLayout.page_index))
          ? Number(receiptLayout.page_index)
          : Math.floor(index / 2);
        if (pageIndex >= pdfDoc.getPageCount()) throw new Error('Квитанция не найдена в PDF');
        const page = pdfDoc.getPage(pageIndex);
        const { width: pageWidth, height: pageHeight } = page.getSize();
        const mmX = pageWidth / 210;
        const mmY = pageHeight / 297;
        // Deposit receipts use a fixed layout: after a 62 mm header, each
        // sender occupies 26 mm, then the 16 mm cashier row begins.
        const receiptOffset = Number(receiptLayout.offset_y_mm) || (index % 2 === 0 ? 10 : 153);
        const senderCount = Array.isArray(receiptLayout.senders) ? receiptLayout.senders.length : 2;
        const topMm = Number(receiptLayout.cashier_top_mm) || (
          isMultiReceiptLayout
            ? receiptOffset + 54 + senderCount * 18 + 4
            : 104
        );
        const heightMm = selectedHeightMm;
        // Older versions appended a second cashier block below the original
        // row. Clear that legacy area before restoring one canonical row.
        if (!isMultiReceiptLayout) {
          const legacyBottomMm = topMm + 49;
          page.drawRectangle({
            x: cashierRowLeftMm * mmX,
            y: pageHeight - legacyBottomMm * mmY,
            width: cashierRowWidthMm * mmX,
            height: (legacyBottomMm - topMm) * mmY,
            color: { type: 'RGB', red: 1, green: 1, blue: 1 } as any,
          });
        }
        page.drawImage(areaImage, {
          x: cashierRowLeftMm * mmX,
          y: pageHeight - (topMm + heightMm) * mmY,
          width: cashierRowWidthMm * mmX,
          height: heightMm * mmY,
        });
      });

      const updatedBytes = await pdfDoc.save();
      const token = String(meta.link_token || fallbackToken || '');
      if (!token) throw new Error('Не найден ключ для обновления PDF');
      const uploadParams = new URLSearchParams({ action: 'upload-url', filePath: pdfPath, token });
      const uploadResponse = await fetch(
        `${supabaseUrl}/functions/v1/upload-payout-pdf?${uploadParams}`,
        { headers: edgeHeaders },
      );
      const uploadResult = await uploadResponse.json();
      if (!uploadResponse.ok) {
        throw new Error(uploadResult.error || 'Не удалось получить доступ для сохранения PDF');
      }
      await uploadPdfToSignedTarget(uploadResult, new Blob([updatedBytes as BlobPart], { type: 'application/pdf' }));

      const receipts = Array.isArray(meta.receipts)
        ? (meta.receipts as Array<Record<string, unknown>>).map((receipt, index) =>
            receiptIndexes.includes(index)
              ? { ...receipt, cashier: clearSignature ? null : cashierNameToSave, cashier_signed: !clearSignature }
              : receipt)
        : undefined;
      const updatedMetadata = {
        ...meta,
        ...(receipts
          ? { receipts }
          : { cashier: clearSignature ? null : cashierNameToSave, cashier_signed: !clearSignature }),
      };
      const { error: updateError } = await supabase
        .from('notifications')
        .update({ metadata: updatedMetadata })
        .eq('id', depositPdfTarget.id);
      if (updateError) throw updateError;

      setDepositPdfTarget(null);
      await refetchNotifications();
      toast({
        title: clearSignature ? 'Подпись отменена' : 'PDF обновлён',
        description: clearSignature
          ? 'Подпись кассира удалена из PDF.'
          : signAllDepositReceipts
          ? 'Имя кассира и подпись сохранены во всех квитанциях PDF.'
          : 'Имя кассира и подпись сохранены в выбранной квитанции.',
      });
    } catch (error) {
      toast({
        title: 'Не удалось обновить PDF',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setSavingId(null);
    }
  };

  const regenerateNotificationPdf = async (notification: Notification, departmentName: string) => {
    const meta = notification.metadata || {};
    const folderKey = String(meta.transaction_id || meta.folder_key || '');
    if (!folderKey) throw new Error('Папка PDF не найдена');

    const date = String(meta.date || notification.created_at.slice(0, 10));
    const pdfPath = String(meta.pdf_path || `${notification.user_id}/${folderKey}/dowod_wyplaty_${date}_${folderKey.slice(0, 8)}.pdf`);
    const folderPath = `${notification.user_id}/${folderKey}`;
    const supabaseUrl = (supabase as any).supabaseUrl as string;
    const supabaseKey = (supabase as any).supabaseKey as string;
    const edgeHeaders = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
    const downloadProtectedFile = (filePath: string) =>
      downloadProtectedPdf(supabaseUrl, supabaseKey, filePath, notification.user_id);
    // Edit the original PDF instead of rebuilding it. This preserves every
    // attachment page and the recipient signature already embedded in the file.
    const [{ PDFDocument, rgb }, pdfjsLib] = await Promise.all([
      import('pdf-lib'),
      import('pdfjs-dist'),
    ]);
    const originalPdf = await downloadProtectedFile(pdfPath);
    const originalBytes = new Uint8Array(await originalPdf.arrayBuffer());

    // Locate the department row from the PDF text layer. Both the client and
    // server PDF layouts use the same value-column X coordinate, but a
    // different Y coordinate, so reading the label makes the edit robust.
    let departmentBaseline: number | undefined;
    try {
      const sourcePdf = await pdfjsLib.getDocument({ data: originalBytes.slice() }).promise;
      const sourcePage = await sourcePdf.getPage(1);
      const textContent = await sourcePage.getTextContent();
      const departmentLabel = textContent.items.find((item: any) => {
        const text = String(item.str || '').toLocaleLowerCase('pl');
        return text.includes('nazwa') && (text.includes('dzia') || text.includes('department'));
      }) as any;
      if (departmentLabel?.transform) departmentBaseline = Number(departmentLabel.transform[5]);
      await sourcePdf.destroy();
    } catch (error) {
      console.warn('Could not locate department label in PDF, using standard layout:', error);
    }

    const pdfDoc = await PDFDocument.load(originalBytes);
    const firstPage = pdfDoc.getPage(0);
    const { width: pageWidth, height: pageHeight } = firstPage.getSize();
    const mmX = pageWidth / 210;
    const mmY = pageHeight / 297;
    const valueX = 70 * mmX;
    const valueWidth = 120 * mmX;
    const rowHeight = 10 * mmY;
    const baseline = departmentBaseline || pageHeight - (83 * mmY) - (6.5 * mmY);
    const valueY = baseline - (3.2 * mmY);

    firstPage.drawRectangle({
      x: valueX + 0.4 * mmX,
      y: valueY,
      width: valueWidth - 0.8 * mmX,
      height: rowHeight - 0.8 * mmY,
      color: rgb(1, 1, 1),
    });

    // Render the selected department through Canvas so Cyrillic text remains
    // supported without replacing or re-encoding the rest of the PDF.
    const canvas = document.createElement('canvas');
    canvas.width = 2400;
    canvas.height = 150;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Не удалось подготовить текст отдела');
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    // The canvas is scaled into a 7 mm-high PDF area. 78 px produces the
    // same visual size as the other 10 pt values in the payout table.
    context.font = '78px Arial, sans-serif';
    context.textBaseline = 'middle';
    context.fillText(departmentName, 10, canvas.height / 2, canvas.width - 20);
    const departmentImage = await pdfDoc.embedPng(canvas.toDataURL('image/png'));
    firstPage.drawImage(departmentImage, {
      x: valueX + 3 * mmX,
      y: valueY + 1.2 * mmY,
      width: valueWidth - 6 * mmX,
      height: rowHeight - 3 * mmY,
    });

    const updatedBytes = await pdfDoc.save();
    const pdfBlob = new Blob([updatedBytes as BlobPart], { type: 'application/pdf' });
    const payoutToken = String(meta.link_token || fallbackToken || '');
    if (!payoutToken) throw new Error('Не найдена ссылка доступа для обновления PDF');
    const uploadParams = new URLSearchParams({
      action: 'upload-url',
      filePath: pdfPath,
      token: payoutToken,
    });
    const uploadUrlResponse = await fetch(
      `${supabaseUrl}/functions/v1/upload-payout-pdf?${uploadParams}`,
      { headers: edgeHeaders },
    );
    const uploadUrlResult = await uploadUrlResponse.json();
    if (!uploadUrlResponse.ok) {
      throw new Error(uploadUrlResult.error || 'Не удалось получить доступ для обновления PDF');
    }
    await uploadPdfToSignedTarget(uploadUrlResult, pdfBlob);
    return pdfPath;
  };

  const saveNotificationDepartment = async () => {
    if (!departmentTarget || !selectedDepartment) return;
    setSavingId(departmentTarget.id);
    try {
      const pdfPath = await regenerateNotificationPdf(departmentTarget, selectedDepartment);
      const metadata = {
        ...(departmentTarget.metadata || {}),
        department_name: selectedDepartment,
        pdf_path: pdfPath,
        allow_amount_edit_on_receipt_upload: allowAmountEditOnReceiptUpload,
      };
      const { error } = await supabase
        .from('notifications')
        .update({ metadata })
        .eq('id', departmentTarget.id);
      if (error) throw error;

      const transactionId = departmentTarget.metadata?.transaction_id as string | undefined;
      if (transactionId) {
        const { error: transactionError } = await supabase
          .from('transactions')
          .update({ department_name: selectedDepartment, cashier_name: selectedDepartment } as any)
          .eq('id', transactionId);
        if (transactionError) {
          // Public payout notifications can reference a transaction owned by another
          // auth context. The notification and PDF are still authoritative here.
          console.warn('Linked transaction department was not updated:', transactionError);
        }
      }

      // An archived payout has a separate accounting row which drives the
      // PDF transactions table. Keep it in sync with the notification and
      // regenerated document as well; otherwise the table shows the old
      // department even though the PDF itself already has the new one.
      const { error: archiveEntryError } = await (supabase as any)
        .from('pdf_archive_entries')
        .update({ department_name: selectedDepartment })
        .eq('source_notification_id', departmentTarget.id)
        .eq('user_id', departmentTarget.user_id);
      if (archiveEntryError) throw archiveEntryError;

      await refetchNotifications();
      setDepartmentTarget(null);
      toast({ title: 'Отдел изменён', description: 'Уведомление, PDF и таблица PDF-транзакций обновлены' });
    } catch (error) {
      toast({
        title: 'Не удалось изменить отдел',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setSavingId(null);
    }
  };

  const archiveNotification = async (archiveType: 'income' | 'expense') => {
    if (!archiveTarget) return;
    const year = getNotificationArchiveYear(archiveTarget);
    const metadata = archiveTarget.metadata || {};
    const archiveReceipts = Array.isArray(metadata.receipts) && metadata.receipts.length > 0
      ? metadata.receipts.filter((receipt): receipt is Record<string, unknown> => Boolean(receipt) && typeof receipt === 'object')
      : [metadata as Record<string, unknown>];
    const validReceipts = archiveReceipts.filter(receipt => Number.isFinite(Number(receipt.amount)));

    if (validReceipts.length === 0) {
      toast({ title: 'Ошибка архивации', description: 'В уведомлении нет корректной суммы', variant: 'destructive' });
      return;
    }

    setSavingId(archiveTarget.id);
    try {
      // Save independent accounting rows. The original PDF and notification are
      // intentionally left untouched; the PDF archive reads these database rows.
      const archiveEntries = validReceipts.map((receipt, receiptIndex) => {
        const rawDate = typeof receipt.date === 'string' ? receipt.date : metadata.date;
        const documentDate = typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rawDate)
          ? rawDate.slice(0, 10)
          : format(new Date(archiveTarget.created_at), 'yyyy-MM-dd');
        const basis = String(receipt.basis || metadata.basis || '');
        return {
          user_id: archiveTarget.user_id,
          source_notification_id: archiveTarget.id,
          receipt_index: receiptIndex,
          type: archiveType,
          amount: Number(receipt.amount),
          currency: String(receipt.currency || metadata.currency || 'PLN'),
          category_id: String(receipt.category_id || metadata.category_id || '') || null,
          department_name: String(receipt.department_name || basis || metadata.department_name || '') || null,
          basis: basis || null,
          issued_to: String(receipt.issued_to || metadata.issued_to || '') || null,
          source_pdf_path: String(metadata.pdf_path || '') || null,
          document_date: documentDate,
        };
      });
      const { error: archiveEntryError } = await (supabase as any)
        .from('pdf_archive_entries')
        .upsert(archiveEntries, { onConflict: 'source_notification_id,receipt_index' });
      if (archiveEntryError) throw archiveEntryError;

      const archivedAt = new Date().toISOString();
      const { error } = await supabase
        .from('notifications')
        .update({
          metadata: {
            ...metadata,
            archive_type: archiveType,
            archive_year: year,
            archived_at: archivedAt,
          },
        })
        .eq('id', archiveTarget.id);
      if (error) throw error;
      setArchiveTarget(null);
      await refetchNotifications();
      try {
        await syncPdfArchiveExportsOnly();
      } catch (exportError) {
        toast({
          title: 'PDF добавлен в архив, но таблица не обновлена',
          description: exportError instanceof Error ? exportError.message : String(exportError),
          variant: 'destructive',
        });
        return;
      }
      toast({
        title: 'Добавлено в архив',
        description: `${year} ${archiveType === 'income' ? 'доход' : 'расход'}`,
      });
    } catch (error) {
      toast({
        title: 'Ошибка архивации',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setSavingId(null);
    }
  };

  const getNotificationPdf = async (notification: Notification) => {
    let filePath = notification.metadata?.pdf_path as string | undefined;
    const transactionId = notification.metadata?.transaction_id as string | undefined;

    if (!filePath && transactionId) {
      const { data: files } = await supabase.storage
        .from('documents')
        .list(`${notification.user_id}/${transactionId}`);
      const pdfFile = files?.find(file => file.name.toLowerCase().endsWith('.pdf'));
      if (pdfFile) filePath = `${notification.user_id}/${transactionId}/${pdfFile.name}`;
    }
    if (!filePath) throw new Error('PDF не найден');

    const supabaseUrl = (supabase as any).supabaseUrl as string;
    const supabaseKey = (supabase as any).supabaseKey as string;
    return {
      blob: await downloadProtectedPdf(supabaseUrl, supabaseKey, filePath, notification.user_id),
      name: filePath.split('/').pop() || `${notification.id}.pdf`,
    };
  };

  const upsertOtherRuleTerms = async (transactionType: 'income' | 'expense', terms: string[]) => {
    if (!user) throw new Error('User not authenticated');
    const departmentName = OTHER_DEPARTMENT_BY_TYPE[transactionType];

    const { data: existingRules, error: loadError } = await supabase
      .from('department_rules')
      .select('id, search_text, department_name, transaction_type')
      .eq('user_id', user.id)
      .eq('transaction_type', transactionType)
      .order('created_at', { ascending: true });

    if (loadError) throw loadError;

    const otherRules = (existingRules || []).filter(rule => rule.department_name === departmentName);
    const primaryRule = otherRules[0];

    if (!primaryRule) {
      const { error: insertError } = await supabase
        .from('department_rules')
        .insert({
          user_id: user.id,
          search_text: mergeRuleTerms('', terms),
          department_name: departmentName,
          transaction_type: transactionType,
        } as any);
      if (insertError) throw insertError;
      return;
    }

    const duplicateRules = otherRules.filter(rule => rule.id !== primaryRule.id);
    const duplicateTerms = duplicateRules.flatMap(rule => splitRuleTerms(String(rule.search_text || '')));
    const mergedText = mergeRuleTerms(String(primaryRule.search_text || ''), [...duplicateTerms, ...terms]);

    const { error: updateError } = await supabase
      .from('department_rules')
      .update({
        search_text: mergedText,
        department_name: departmentName,
        transaction_type: transactionType,
      } as any)
      .eq('id', primaryRule.id)
      .eq('user_id', user.id);

    if (updateError) throw updateError;

    if (duplicateRules.length > 0) {
      const { error: deleteError } = await supabase
        .from('department_rules')
        .delete()
        .eq('user_id', user.id)
        .in('id', duplicateRules.map(rule => rule.id));
      if (deleteError) throw deleteError;
    }
  };

  const handleApproveRuleRequest = async (notification: Notification) => {
    const terms = Array.isArray(notification.metadata?.terms)
      ? (notification.metadata.terms as unknown[]).map(String).map(normalizeRuleTerm).filter(Boolean)
      : [];
    const transactionTypes = Array.isArray(notification.metadata?.transaction_types)
      ? (notification.metadata.transaction_types as unknown[]).filter((type): type is 'income' | 'expense' => type === 'income' || type === 'expense')
      : [];

    if (terms.length === 0 || transactionTypes.length === 0) {
      toast({ title: 'Нет слов для добавления', variant: 'destructive' });
      return;
    }

    setSavingId(notification.id);
    try {
      for (const transactionType of Array.from(new Set(transactionTypes))) {
        await upsertOtherRuleTerms(transactionType, terms);
      }

      await deleteNotification(notification.id);
      await refetchNotifications();
      toast({ title: 'Слова добавлены в поиск', description: terms.join(', ') });
    } catch (error) {
      console.error('Failed to approve rule request:', error);
      toast({
        title: 'Ошибка',
        description: error instanceof Error ? error.message : 'Не удалось добавить слова',
        variant: 'destructive',
      });
    } finally {
      setSavingId(null);
    }
  };

  const handleRejectRuleRequest = async (notification: Notification) => {
    await deleteNotification(notification.id);
    toast({ title: 'Запрос отклонён' });
  };

  useEffect(() => {
    if (!user) return;
    supabase
      .from('shared_payout_links')
      .select('token')
      .eq('owner_user_id', user.id)
      .eq('is_active', true)
      .limit(1)
      .then(({ data }) => {
        if (data && data.length > 0) setFallbackToken(data[0].token);
      });
  }, [user]);

  useEffect(() => {
    const ids = notifications
      .filter(n => !n.metadata?.department_name && n.metadata?.transaction_id)
      .map(n => n.metadata!.transaction_id as string);
    if (ids.length === 0) return;
    supabase
      .from('transactions')
      .select('id, cashier_name')
      .in('id', ids)
      .then(({ data }) => {
        if (!data) return;
        const map: Record<string, string> = {};
        data.forEach((tx: { id: string; cashier_name: string | null }) => {
          if (tx.cashier_name) map[tx.id] = tx.cashier_name;
        });
        setDeptMap(map);
      });
  }, [notifications]);

  const isHiddenInInbox = (notification: Notification) => Boolean(notification.metadata?.archived_only);
  const incomeNotifications = yearFilteredNotifications.filter(notification => isDepositNotification(notification) && !isHiddenInInbox(notification));
  const ruleRequests = yearFilteredNotifications.filter(
    n => !isDepositNotification(n) && isRuleRequestNotification(n)
  );
  const reminderAlerts = yearFilteredNotifications.filter(n => n.type === 'reminder_alert');
  const archivedNotifications = getArchivedNotifications(yearFilteredNotifications);
  const payoutNotifications = yearFilteredNotifications.filter(
    n => !isDepositNotification(n) && !isRuleRequestNotification(n) && n.type !== 'reminder_alert' && !isHiddenInInbox(n)
  );
  const withoutPhotos = payoutNotifications.filter(n => n.metadata?.images_skipped);
  const withPhotos = payoutNotifications.filter(n => !n.metadata?.images_skipped);
  const extensionNotifications = Array.from(
    new Map([...ruleRequests, ...reminderAlerts, ...archivedNotifications].map(notification => [notification.id, notification])).values(),
  ).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  // Search works across the inbox and PDF archive, independent of the selected tab.
  const searchActive = Boolean(searchText.trim() || searchDate || searchYear !== 'all' || searchDepartment !== 'all' || searchCurrency !== 'all' || searchFolder !== 'all');
  const searchSources: Record<string, Notification[]> = {
    expense: withPhotos,
    income: incomeNotifications,
    no_photos: withoutPhotos,
    extension: extensionNotifications,
  };
  const allSearchNotifications = Array.from(new Map(Object.values(searchSources).flat().map(item => [item.id, item])).values());
  const departmentOf = (item: Notification) => String(item.metadata?.department_name || deptMap[item.metadata?.transaction_id as string] || '').trim();
  const currenciesOf = (item: Notification) => {
    const receipts = Array.isArray(item.metadata?.receipts) ? item.metadata.receipts as Array<Record<string, unknown>> : [];
    return [item.metadata?.currency, item.metadata?.custom_currency, ...receipts.flatMap(receipt => [receipt.currency, receipt.custom_currency, receipt.display_currency])]
      .filter(Boolean).map(value => String(value).trim().toUpperCase());
  };
  const searchYears = [...new Set(allSearchNotifications.map(item => new Date(item.created_at).getFullYear()).filter(Number.isFinite))].sort((a, b) => b - a);
  const searchDepartments = [...new Set(allSearchNotifications.map(departmentOf).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const searchCurrencies = [...new Set(allSearchNotifications.flatMap(currenciesOf))].sort();
  const searchResults = (searchFolder === 'all' ? allSearchNotifications : searchSources[searchFolder] || []).filter(item => {
    const date = new Date(item.created_at);
    if (Number.isNaN(date.getTime())) return false;
    if (searchDate && format(date, 'yyyy-MM-dd') !== searchDate) return false;
    if (searchYear !== 'all' && String(date.getFullYear()) !== searchYear) return false;
    if (searchDepartment !== 'all' && departmentOf(item) !== searchDepartment) return false;
    if (searchCurrency !== 'all' && !currenciesOf(item).includes(searchCurrency)) return false;
    const query = searchText.trim().toLocaleLowerCase();
    return !query || [item.title, item.message, departmentOf(item), JSON.stringify(item.metadata || {})].join(' ').toLocaleLowerCase().includes(query);
  }).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const pushEnabled = pushPermission === 'granted' && hasPushSubscription;
  const pushActionLabel = pushEnabled ? 'Проверить push' : 'Включить push';
  const displayed =
    activeTab === 'income'
      ? incomeNotifications
      : activeTab === 'extension'
      ? [...ruleRequests, ...reminderAlerts]
      : activeTab === 'all'
        ? withPhotos
        : withoutPhotos;
  const currentYear = new Date().getFullYear();
  const notificationYear = (notification: Notification) => new Date(notification.created_at).getFullYear();
  const selectableNotifications = searchActive ? searchResults : activeTab === 'extension' ? [...ruleRequests, ...reminderAlerts] : displayed.filter(notification => {
    const year = notificationYear(notification);
    return year === currentYear || expandedNotificationYears.has(`${activeTab}-${year}`);
  });
  const selectedInCurrentTab = selectableNotifications.filter(notification => selectedNotificationIds.has(notification.id));
  const areAllCurrentTabNotificationsSelected = selectableNotifications.length > 0
    && selectedInCurrentTab.length === selectableNotifications.length;

  const toggleSelectAllCurrentTab = () => {
    setSelectedNotificationIds(previous => {
      const next = new Set(previous);
      if (areAllCurrentTabNotificationsSelected) {
        selectableNotifications.forEach(notification => next.delete(notification.id));
      } else {
        selectableNotifications.forEach(notification => next.add(notification.id));
      }
      return next;
    });
  };
  const visibleNotifications = searchActive ? searchResults : activeTab === 'extension'
    ? [...ruleRequests, ...reminderAlerts]
    : selectableNotifications;
  const incomeUnread = incomeNotifications.filter(n => !n.is_read).length;
  const noPhotosUnread = withoutPhotos.filter(n => !n.is_read).length;
  const ruleRequestsUnread = ruleRequests.filter(n => !n.is_read).length;
  // Archive totals and ZIPs must use every archived document, not only the
  // first page of the “Расширение” tab.
  const archiveGroups = archivedNotifications.reduce<Record<string, Notification[]>>((groups, notification) => {
    const type = notification.metadata?.archive_type === 'income' ? 'income' : 'expense';
    const year = Number(notification.metadata?.archive_year) || getNotificationArchiveYear(notification);
    const key = `${year}-${type}`;
    (groups[key] ||= []).push(notification);
    return groups;
  }, {});

  const downloadArchive = async (year: string, items: Notification[]) => {
    setDownloadingArchive(year);
    try {
      const zip = new JSZip();
      const folder = zip.folder(year);
      if (!folder) throw new Error('Не удалось создать архив');
      folder.folder('Доходы');
      folder.folder('Расходы');

      const usedArchiveNames = new Set<string>();

      const getArchiveFileName = (notification: Notification) => {
        const metadata = notification.metadata || {};
        const safeFilePart = (value: unknown, fallback: string) => String(value || fallback)
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/[. ]+$/g, '') || fallback;
        const dateValue = String(metadata.date || notification.created_at).slice(0, 10);
        const datePart = dateValue.split('-').reverse().join('.');
        const department = safeFilePart(metadata.department_name || metadata.department, 'Без отдела');
        const baseName = `${datePart} — ${department}`;
        return `${baseName}.pdf`;
      };

      for (const notification of items) {
        const { blob } = await getNotificationPdf(notification);
        const category = notification.metadata?.archive_type === 'income' ? 'Доходы' : 'Расходы';
        const month = getNotificationArchiveMonth(notification);
        const monthFolder = folder.folder(category)?.folder(month);
        if (!monthFolder) throw new Error('Не удалось создать папку архива');
        const baseArchiveName = getArchiveFileName(notification).slice(0, -4);
        let archiveFileName = `${baseArchiveName}.pdf`;
        const nameKey = (name: string) => `${category}/${month}/${name}`;
        if (usedArchiveNames.has(nameKey(archiveFileName))) {
          archiveFileName = `${baseArchiveName} — ${notification.id}.pdf`;
        }
        usedArchiveNames.add(nameKey(archiveFileName));
        monthFolder.file(archiveFileName, blob);
      }

      const archiveBlob = await zip.generateAsync({
        type: 'blob',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });
      const url = URL.createObjectURL(archiveBlob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${year}.zip`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast({
        title: 'Ошибка создания архива',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setDownloadingArchive(null);
    }
  };

  const selectedArchiveNotifications = archivedNotifications.filter(notification => selectedArchiveIds.has(notification.id));

  const getArchiveDisplayName = (notification: Notification) => {
    const metadata = notification.metadata || {};
    const date = String(metadata.date || notification.created_at).slice(0, 10).split('-').reverse().join('.');
    const department = String(metadata.department_name || 'Без отдела');
    return `${date} — ${department}.pdf`;
  };

  const handleDownloadSelectedArchive = async () => {
    try {
      for (const notification of selectedArchiveNotifications) {
        const { blob } = await getNotificationPdf(notification);
        downloadPdfBlob(blob, getArchiveDisplayName(notification));
      }
    } catch (error) {
      toast({ title: 'Ошибка скачивания', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
    }
  };

  const handleCopySelectedArchive = async () => {
    await navigator.clipboard.writeText(selectedArchiveNotifications.map(getArchiveDisplayName).join('\n'));
    toast({ title: 'Скопировано', description: `Выбрано PDF: ${selectedArchiveNotifications.length}` });
  };

  const handleShareSelectedArchive = async () => {
    try {
      const files: File[] = [];
      for (const notification of selectedArchiveNotifications) {
        const { blob } = await getNotificationPdf(notification);
        files.push(new File([blob], getArchiveDisplayName(notification), { type: 'application/pdf' }));
      }
      if (navigator.share && (!navigator.canShare || navigator.canShare({ files }))) {
        await navigator.share({ title: 'PDF документы', files });
      } else {
        await navigator.clipboard.writeText(files.map(file => file.name).join('\n'));
        toast({ title: 'Названия скопированы', description: 'Браузер не поддерживает отправку PDF-файлов.' });
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      toast({ title: 'Ошибка отправки', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
    }
  };

  const handleDeleteSelectedArchive = async () => {
    if (selectedArchiveNotifications.length === 0) return;
    if (!window.confirm(`Удалить без возможности восстановления ${selectedArchiveNotifications.length} PDF из ZIP-архива?`)) return;
    try {
      const ids = selectedArchiveNotifications.map(notification => notification.id);
      const { error } = await supabase.from('notifications').delete().in('id', ids);
      if (error) throw error;
      setSelectedArchiveIds(new Set());
      await refetchNotifications();
      toast({ title: 'PDF удалены из ZIP-архива', description: `Удалено документов: ${selectedArchiveNotifications.length}` });
    } catch (error) {
      toast({ title: 'Ошибка удаления', description: error instanceof Error ? error.message : String(error), variant: 'destructive' });
    }
  };

  return (
    <div className="animate-fade-in w-full min-w-0 max-w-full overflow-x-hidden">
      <div className="mb-4 flex min-w-0 flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <Mail className="h-6 w-6 text-primary" />
          <h3 className="text-lg font-semibold text-foreground">
            Уведомления
            {unreadCount > 0 && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                ({unreadCount} непрочитанных)
              </span>
            )}
          </h3>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
          <Button
            variant="outline"
            size="icon"
            className="h-10 w-10 sm:hidden"
            onClick={enablePushNotifications}
            aria-label={pushActionLabel}
            title={pushActionLabel}
          >
            <BellRing className="h-5 w-5" />
          </Button>
          <Button variant="outline" size="sm" className="hidden sm:inline-flex" onClick={enablePushNotifications}>
            <BellRing className="h-4 w-4 mr-2" />
            {pushActionLabel}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void restorePdfNotifications()} disabled={isRestoringPdfs}>
            {isRestoringPdfs ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RotateCcw className="h-4 w-4 mr-2" />}
            Восстановить PDF
          </Button>
          {selectableNotifications.length > 0 && (
            <Button variant="outline" size="sm" onClick={toggleSelectAllCurrentTab}>
              <CheckCheck className="h-4 w-4 mr-2" />
              {areAllCurrentTabNotificationsSelected ? 'Снять выбор' : 'Выбрать все'}
            </Button>
          )}
          {selectedNotifications.length > 0 && (
            <>
              <span className="w-full text-sm text-muted-foreground sm:w-auto">
                Выбрано: {selectedNotifications.length}
              </span>
              <Button variant="outline" size="sm" onClick={handleBulkMarkAsRead}>
                <CheckCheck className="h-4 w-4 mr-2" />
                Прочитано
              </Button>
              <Button variant="outline" size="sm" onClick={handleBulkMarkAsUnread}>
                <Mail className="h-4 w-4 mr-2" />
                Не прочитано
              </Button>
              <Button variant="outline" size="sm" onClick={handleCopySelected}>
                <Copy className="h-4 w-4 mr-2" />
                Копировать
              </Button>
              <Button variant="outline" size="sm" onClick={handleShareSelected}>
                <Share2 className="h-4 w-4 mr-2" />
                Передать
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={handleBulkDelete}
                disabled={isBulkDeleting}
              >
                {isBulkDeleting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Trash2 className="h-4 w-4 mr-2" />}
                Удалить
              </Button>
              <Button variant="ghost" size="sm" onClick={clearSelection}>
                <X className="h-4 w-4 mr-2" />
                Снять выбор
              </Button>
            </>
          )}
        </div>
      </div>

      {notificationsError && <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
        <span>{notificationsError}</span><Button variant="outline" size="sm" onClick={() => void refetchNotifications()}>Повторить</Button>
      </div>}
      <div className="mb-4 space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={searchText} onChange={event => setSearchText(event.target.value)} placeholder="Поиск уведомлений..." aria-label="Поиск уведомлений" className="pl-9 pr-12" />
          <Button type="button" variant="ghost" size="icon" className="absolute right-0 top-0 h-full" onClick={() => setShowSearchFilters(value => !value)} aria-label="Фильтры поиска" aria-expanded={showSearchFilters}>
            <SlidersHorizontal className="h-4 w-4" />
          </Button>
        </div>
        {showSearchFilters && <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1"><Label htmlFor="notification-search-date">Дата уведомления</Label><Input id="notification-search-date" type="date" value={searchDate} onChange={event => setSearchDate(event.target.value)} /></div>
          <div className="space-y-1"><Label>Год</Label><Select value={searchYear} onValueChange={setSearchYear}><SelectTrigger aria-label="Год"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Все годы</SelectItem>{searchYears.map(year => <SelectItem key={year} value={String(year)}>{year}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1"><Label>Отдел</Label><Select value={searchDepartment} onValueChange={setSearchDepartment}><SelectTrigger aria-label="Отдел"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Все отделы</SelectItem>{searchDepartments.map(department => <SelectItem key={department} value={department}>{department}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1"><Label>Валюта</Label><Select value={searchCurrency} onValueChange={setSearchCurrency}><SelectTrigger aria-label="Валюта"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Все валюты</SelectItem>{searchCurrencies.map(currency => <SelectItem key={currency} value={currency}>{currency}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-1"><Label>Папка</Label><Select value={searchFolder} onValueChange={setSearchFolder}><SelectTrigger aria-label="Папка"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Все папки</SelectItem><SelectItem value="expense">Расходы</SelectItem><SelectItem value="income">Доходы</SelectItem><SelectItem value="no_photos">Без вложений</SelectItem><SelectItem value="extension">Расширение и архив</SelectItem></SelectContent></Select></div>
          <Button type="button" variant="ghost" size="sm" className="sm:col-span-2 lg:col-span-5 justify-self-start" onClick={() => { setSearchText(''); setSearchDate(''); setSearchYear('all'); setSearchDepartment('all'); setSearchCurrency('all'); setSearchFolder('all'); }}>Сбросить поиск</Button>
        </div>}
      </div>

      {searchActive && <p className="mb-3 text-sm text-muted-foreground">Найдено уведомлений: {searchResults.length}</p>}

      {/* Tabs */}
      <div className="mb-5 flex max-w-full gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain border-b border-border">
        <button
          onClick={() => setActiveTab('all')}
          className={cn(
            'px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors',
            activeTab === 'all'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          Расходы
          {withPhotos.length > 0 && (
            <span className="ml-2 text-xs bg-muted text-muted-foreground rounded-full px-1.5 py-0.5">
              {withPhotos.length}
            </span>
          )}
        </button>
        <button
          onClick={() => setActiveTab('income')}
          className={cn(
            'flex items-center gap-1.5 px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap',
            activeTab === 'income'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          <Banknote className="h-3.5 w-3.5" />
          Доходы
          {incomeNotifications.length > 0 && (
            <span className={cn(
              'ml-1 text-xs rounded-full px-1.5 py-0.5',
              incomeUnread > 0
                ? 'bg-green-500/20 text-green-500 font-semibold'
                : 'bg-muted text-muted-foreground'
            )}>
              {incomeNotifications.length}
            </span>
          )}
        </button>
        <button
          onClick={() => setActiveTab('no_photos')}
          className={cn(
            'flex items-center gap-1.5 px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap',
            activeTab === 'no_photos'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          <ImageOff className="h-3.5 w-3.5" />
          Без вложений
          {withoutPhotos.length > 0 && (
            <span className={cn(
              'ml-1 text-xs rounded-full px-1.5 py-0.5',
              noPhotosUnread > 0
                ? 'bg-yellow-500/20 text-yellow-500 font-semibold'
                : 'bg-muted text-muted-foreground'
            )}>
              {withoutPhotos.length}
            </span>
          )}
        </button>
        <button
          onClick={() => setActiveTab('extension')}
          className={cn(
            'px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap',
            activeTab === 'extension'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          Расширение
          {(ruleRequests.length + reminderAlerts.length + archivedNotifications.length) > 0 && (
            <span className={cn(
              'ml-2 text-xs rounded-full px-1.5 py-0.5',
              ruleRequestsUnread > 0
                ? 'bg-yellow-500/20 text-yellow-500 font-semibold'
                : 'bg-muted text-muted-foreground'
            )}>
              {ruleRequests.length + reminderAlerts.length + archivedNotifications.length}
            </span>
          )}
        </button>
      </div>

      {isLoading ? (
        <div className="p-12 text-center text-muted-foreground">
          Загрузка...
        </div>
      ) : searchActive && searchResults.length === 0 ? (
        <div className="p-12 text-center text-muted-foreground">По вашему запросу уведомления не найдены</div>
      ) : !searchActive && displayed.length === 0 && !(activeTab === 'extension' && extensionNotifications.length > 0) ? (
        <div className="p-12 text-center text-muted-foreground">
          <Mail className="h-16 w-16 mx-auto mb-4 opacity-30" />
          {activeTab === 'all' ? (
            <>
              <p className="text-lg">Нет уведомлений</p>
              <p className="text-sm mt-1">Здесь будут отображаться расходные ордера с фото</p>
            </>
          ) : activeTab === 'income' ? (
            <>
              <Banknote className="h-12 w-12 mx-auto mb-3 opacity-30" />
              <p className="text-lg">Нет уведомлений о доходах</p>
              <p className="text-sm mt-1">Здесь будут документы, отправленные через ссылку Dowód wpłaty</p>
            </>
          ) : activeTab === 'extension' ? (
            <>
              <p className="text-lg">Нет архивов и запросов расширения</p>
              <p className="text-sm mt-1">Добавьте PDF уведомления в архив доходов или расходов</p>
            </>
          ) : (
            <>
              <ImageOff className="h-12 w-12 mx-auto mb-3 opacity-30" />
              <p className="text-lg">Нет ордеров без вложений</p>
              <p className="text-sm mt-1">Все ордера содержат фотовложения</p>
            </>
          )}
        </div>
      ) : (
        <div className="min-w-0 max-w-full space-y-3 overflow-x-hidden touch-pan-y" aria-label="Список уведомлений">
          {!searchActive && activeTab === 'extension' && selectedArchiveNotifications.length > 0 && (
            <div className="sticky top-2 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-destructive/50 bg-destructive/5 p-3 shadow-lg">
              <span className="mr-1 text-sm font-medium">Выбрано PDF: {selectedArchiveNotifications.length}</span>
              <Button variant="outline" size="sm" className="gap-1.5" onClick={handleCopySelectedArchive}>
                <Copy className="h-4 w-4" /> Копировать
              </Button>
              <Button variant="outline" size="sm" className="gap-1.5" onClick={handleShareSelectedArchive}>
                <Share2 className="h-4 w-4" /> Поделиться
              </Button>
              <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void handleDownloadSelectedArchive()}>
                <Download className="h-4 w-4" /> Скачать
              </Button>
              <Button variant="destructive" size="sm" className="gap-1.5" onClick={() => void handleDeleteSelectedArchive()}>
                <Trash2 className="h-4 w-4" /> Удалить из архива
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setSelectedArchiveIds(new Set())}>Снять выбор</Button>
            </div>
          )}
          {!searchActive && activeTab === 'extension' && [...new Set(Object.keys(archiveGroups).map(key => key.split('-')[0]))].sort((a, b) => Number(b) - Number(a)).map(year => {
            const yearExpanded = expandedArchiveYears.has(year);
            const yearGroups = Object.entries(archiveGroups).filter(([key]) => key.startsWith(`${year}-`));
            const yearCount = yearGroups.reduce((total, [, items]) => total + items.length, 0);
            return <div key={year} className="rounded-xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-expanded={yearExpanded} onClick={() => setExpandedArchiveYears(previous => {
                const next = new Set(previous);
                if (next.has(year)) next.delete(year); else next.add(year);
                return next;
              })}>
                <FolderArchive className="h-6 w-6 text-primary" />
                <div className="flex-1"><p className="font-semibold">{year}</p><p className="text-xs text-muted-foreground">PDF-файлов: {yearCount}</p></div>
                <ChevronDown className={cn('h-4 w-4 text-muted-foreground transition-transform', yearExpanded && 'rotate-180')} />
              </button>
              <Button variant="outline" size="sm" className="gap-2" onClick={() => void downloadArchive(year, yearGroups.flatMap(([, items]) => items))} disabled={downloadingArchive !== null}>
                {downloadingArchive === year ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                Скачать ZIP
              </Button>
              </div>
              {yearExpanded && <div className="mt-4 space-y-3 border-t border-border pt-3">{yearGroups.map(([key, items]) => {
            const [, type] = key.split('-');
            const label = type === 'income' ? 'Доходы' : 'Расходы';
            const isExpanded = expandedArchiveGroups.has(key);
            return (
              <div key={key} className="rounded-xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    className="flex min-w-0 items-center gap-3 text-left"
                    onClick={() => setExpandedArchiveGroups(prev => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })}
                    aria-expanded={isExpanded}
                  >
                    <FolderArchive className="h-6 w-6 text-primary" />
                    <div>
                      <p className="font-semibold">{label}</p>
                      <p className="text-xs text-muted-foreground">PDF-файлов: {items.length}</p>
                    </div>
                    <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", isExpanded && "rotate-180")} />
                  </button>
                </div>
                {isExpanded && (
                  <div className="mt-4 space-y-2 border-t border-border pt-3">
                    {items.map(notification => {
                      const issuedTo = notification.metadata?.issued_to as string | undefined;
                      const pdfPath = notification.metadata?.pdf_path as string | undefined;
                      const metadata = notification.metadata || {};
                      const displayName = getArchiveDisplayName(notification);
                      const amount = Number(metadata.amount);
                      const currency = String(metadata.currency || 'PLN');
                      return (
                        <div
                          key={notification.id}
                          className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2"
                        >
                          <Checkbox
                            checked={selectedArchiveIds.has(notification.id)}
                            onCheckedChange={(checked) => setSelectedArchiveIds(previous => {
                              const next = new Set(previous);
                              if (checked) next.add(notification.id);
                              else next.delete(notification.id);
                              return next;
                            })}
                            aria-label={`Выбрать ${displayName}`}
                          />
                          <div className="flex min-w-0 items-center gap-2">
                            <FileText className="h-4 w-4 flex-shrink-0 text-primary" />
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">
                                {issuedTo || notification.title || 'PDF документ'}
                                {Number.isFinite(amount) && amount > 0 && (
                                  <span className="ml-2 text-primary">{amount.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {currency}</span>
                                )}
                              </p>
                              <p className="truncate text-xs text-muted-foreground">
                                {displayName || pdfPath?.split('/').pop() || format(new Date(notification.created_at), 'dd.MM.yyyy HH:mm')}
                              </p>
                            </div>
                          </div>
                          {notification.type === 'payout' && <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 flex-shrink-0 text-violet-500 hover:bg-violet-500/10 hover:text-violet-600"
                            onClick={() => {
                              setDepartmentTarget(notification);
                              setSelectedDepartment(
                                String(
                                  notification.metadata?.department_name
                                  || deptMap[notification.metadata?.transaction_id as string]
                                  || '',
                                ),
                              );
                              setAllowAmountEditOnReceiptUpload(
                                notification.metadata?.allow_amount_edit_on_receipt_upload !== false,
                              );
                            }}
                            disabled={savingId === notification.id}
                            aria-label="Изменить PDF"
                            title="Изменить PDF"
                          >
                            <Pencil className="h-4 w-4" />
                          </Button>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}</div>}
            </div>;
          })}
          {visibleNotifications.map((notification) => (
            <NotificationCard
              key={notification.id}
              notification={notification}
              onMarkAsRead={markAsRead}
              onDelete={deleteNotification}
              resolvedDepartment={deptMap[notification.metadata?.transaction_id as string] || undefined}
              payoutToken={notification.metadata?.link_token || fallbackToken}
              onApproveRuleRequest={handleApproveRuleRequest}
              onRejectRuleRequest={handleRejectRuleRequest}
              onArchive={isHiddenInInbox(notification) || (!searchActive && activeTab === 'extension') ? undefined : setArchiveTarget}
              onChangeDepartment={(item) => {
                setDepartmentTarget(item);
                setSelectedDepartment(String(item.metadata?.department_name || deptMap[item.metadata?.transaction_id as string] || ''));
                setAllowAmountEditOnReceiptUpload(item.metadata?.allow_amount_edit_on_receipt_upload !== false);
              }}
              onEditDepositPdf={openDepositPdfEditor}
              onEditDepositDetails={openDepositDetailsEditor}
              savingId={savingId}
              swipedId={swipedId}
              onSwipe={setSwipedId}
              selected={selectedNotificationIds.has(notification.id)}
              onSelectedChange={toggleNotificationSelection}
            />
          ))}
          {!searchActive && activeTab !== 'extension' && [...new Set(displayed.map(notificationYear))].filter(year => year !== currentYear).sort((a, b) => b - a).map(year => {
            const key = `${activeTab}-${year}`;
            const expanded = expandedNotificationYears.has(key);
            return <Button key={key} variant="outline" className="w-full justify-between" onClick={() => setExpandedNotificationYears(previous => {
              const next = new Set(previous);
              if (next.has(key)) next.delete(key); else next.add(key);
              return next;
            })}>{expanded ? 'Скрыть' : 'Показать'} {year} ({displayed.filter(item => notificationYear(item) === year).length}) <ChevronDown className={cn('h-4 w-4', expanded && 'rotate-180')} /></Button>;
          })}
        </div>
      )}

      <Dialog
        open={Boolean(depositDetailsTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDepositDetailsTarget(null);
            setDepositReceiptDrafts([]);
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Изменить сумму и валюту PDF</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground break-all">
            {String(depositDetailsTarget?.metadata?.pdf_path || '').split('/').pop() || 'PDF-документ'}
          </p>
          <div className="space-y-3">
            {depositDetailsReceipts.map((receipt, index) => {
              const draft = depositReceiptDrafts[index];
              if (!draft) return null;
              return (
                <div key={index} className="rounded-lg border p-3 space-y-3">
                  <p className="text-sm font-medium">
                    Квитанция {index + 1}{receipt.issued_to ? ` — ${String(receipt.issued_to)}` : ''}
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor={`deposit-amount-${index}`}>Сумма</Label>
                      <Input
                        id={`deposit-amount-${index}`}
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={draft.amount}
                        onChange={(event) => updateDepositReceiptDraft(index, { amount: event.target.value })}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>Валюта</Label>
                      <Select value={draft.currency} onValueChange={(value) => updateDepositReceiptDraft(index, { currency: value as DepositCurrency })}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="PLN">PLN</SelectItem>
                          <SelectItem value="USD">USD</SelectItem>
                          <SelectItem value="EUR">EUR</SelectItem>
                          <SelectItem value="UAH">UAH</SelectItem>
                          <SelectItem value="OTHER">Другая</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {draft.currency === 'OTHER' && (
                    <div className="space-y-2">
                      <Label htmlFor={`deposit-custom-currency-${index}`}>Название валюты</Label>
                      <Input
                        id={`deposit-custom-currency-${index}`}
                        value={draft.customCurrency}
                        onChange={(event) => updateDepositReceiptDraft(index, { customCurrency: event.target.value })}
                        placeholder="Например: GBP"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <Button className="gap-2" onClick={() => void saveDepositDetails()} disabled={Boolean(savingId) || depositReceiptDrafts.length === 0}>
            {savingId ? <Loader2 className="h-4 w-4 animate-spin" /> : <Pencil className="h-4 w-4" />}
            Сохранить в PDF
          </Button>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(depositPdfTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDepositPdfTarget(null);
            setSelectedReceiptIndex('0');
            setCashierName('');
            setSignAllDepositReceipts(false);
            clearCashierSignature();
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{depositPdfTarget?.type === 'payout' ? 'Подписать расходный ордер' : 'Редактировать Dowód wpłaty'}</DialogTitle>
          </DialogHeader>
          {depositReceipts.length > 1 && (
            <div className="space-y-2">
              <Label>Квитанция</Label>
              <Select
                value={selectedReceiptIndex}
                onValueChange={(value) => {
                  setSelectedReceiptIndex(value);
                  setCashierName(String(depositReceipts[Number(value)]?.cashier || ''));
                  clearCashierSignature();
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {depositReceipts.map((receipt, index) => (
                    <SelectItem key={index} value={String(index)}>
                      Квитанция {index + 1}: {String(receipt.issued_to || 'без имени')}
                      {receipt.amount ? ` - ${String(receipt.amount)} ${String(receipt.currency || '')}` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-3 rounded-md border p-3">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor="deposit-cashier-name">Кассир - Имя Фамилия</Label>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => void fillCashierFromProfile()}>
                  Из профиля
                </Button>
                {depositReceipts.length > 1 && (
                  <div className="flex items-center gap-2">
                  <Label htmlFor="sign-all-deposit-receipts" className="cursor-pointer text-xs text-muted-foreground">
                    Подписать все квитанции
                  </Label>
                  <Switch
                    id="sign-all-deposit-receipts"
                    checked={signAllDepositReceipts}
                    onCheckedChange={setSignAllDepositReceipts}
                  />
                  </div>
                )}
              </div>
            </div>
            <Input
              id="deposit-cashier-name"
              value={cashierName}
              onChange={(event) => setCashierName(event.target.value)}
              placeholder="Введите имя и фамилию кассира"
            />
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <Label>Подпись кассира</Label>
              <Button type="button" variant="ghost" size="sm" onClick={clearCashierSignature}>
                Очистить
              </Button>
            </div>
            <canvas
              ref={cashierSignatureRef}
              width={700}
              height={180}
              className="h-36 w-full touch-none rounded-md border bg-white cursor-crosshair"
              onPointerDown={startCashierSignature}
              onPointerMove={drawCashierSignature}
              onPointerUp={() => { drawingCashierSignature.current = false; }}
              onPointerCancel={() => { drawingCashierSignature.current = false; }}
              onPointerLeave={() => { drawingCashierSignature.current = false; }}
            />
          </div>
          </div>
          <Button
            className="gap-2"
            onClick={() => void saveDepositPdf(false)}
            disabled={!cashierName.trim() || Boolean(savingId)}
          >
            {savingId ? <Loader2 className="h-4 w-4 animate-spin" /> : <Pencil className="h-4 w-4" />}
            Сохранить в PDF
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void saveDepositPdf(true)}
            disabled={Boolean(savingId)}
          >
            Отменить подпись
          </Button>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(departmentTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDepartmentTarget(null);
            setSelectedDepartment('');
            setAllowAmountEditOnReceiptUpload(true);
          }
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Выберите отдел</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Отдел изменится в уведомлении, связанной транзакции и в сохранённом PDF-файле.
          </p>
          <Select value={selectedDepartment} onValueChange={setSelectedDepartment}>
            <SelectTrigger>
              <SelectValue placeholder="Выберите отдел" />
            </SelectTrigger>
            <SelectContent>
              {[...new Set(categories.map((category) => category.name))]
                .sort((a, b) => a.localeCompare(b, 'ru'))
                .map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          <div className="space-y-3 rounded-md border p-3">
            <Label className="text-sm font-medium">Сумма</Label>
            <div className="flex items-start gap-3">
              <Checkbox
                id="allow-amount-edit-on-receipt-upload"
                checked={allowAmountEditOnReceiptUpload}
                onCheckedChange={(checked) => setAllowAmountEditOnReceiptUpload(checked === true)}
              />
              <Label
                htmlFor="allow-amount-edit-on-receipt-upload"
                className="cursor-pointer text-sm font-normal leading-snug"
              >
                Разрешить автору ордера без вложений видеть и редактировать сумму при добавлении файлов
              </Label>
            </div>
          </div>
          <Button
            className="gap-2"
            onClick={saveNotificationDepartment}
            disabled={!selectedDepartment || Boolean(savingId)}
          >
            {savingId
              ? <Loader2 className="h-4 w-4 animate-spin" />
              : <Building2 className="h-4 w-4" />}
            Сохранить и обновить PDF
          </Button>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(archiveTarget)} onOpenChange={(open) => !open && setArchiveTarget(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Добавить PDF в архив</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Выберите тип документа. Год будет определён по дате уведомления.
          </p>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <Button
              variant="outline"
              className="h-12 border-green-500/50 text-green-600"
              onClick={() => archiveNotification('income')}
              disabled={Boolean(savingId)}
            >
              Доход
            </Button>
            <Button
              variant="outline"
              className="h-12 border-red-500/50 text-red-600"
              onClick={() => archiveNotification('expense')}
              disabled={Boolean(savingId)}
            >
              Расход
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};
