import { supabase } from '@/integrations/supabase/client';

const edgeUrl = () => `${(supabase as any).supabaseUrl as string}/functions/v1/upload-payout-pdf`;
const publishableKey = () => (supabase as any).supabaseKey as string;

const headers = async () => {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token || publishableKey();
  return { apikey: publishableKey(), Authorization: `Bearer ${token}` };
};

export const getProtectedPayoutPdfUrl = async (filePath: string, userId: string) => {
  const params = new URLSearchParams({ action: 'sign', filePath, userId });
  const response = await fetch(`${edgeUrl()}?${params}`, { headers: await headers() });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.signedUrl) throw new Error(payload.error || 'Не удалось получить ссылку на PDF');
  return String(payload.signedUrl);
};

export const downloadProtectedPayoutPdf = async (filePath: string, userId: string) => {
  const url = await getProtectedPayoutPdfUrl(filePath, userId);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Не удалось загрузить PDF: HTTP ${response.status}`);
  return response.blob();
};

export const uploadProtectedPayoutPdf = async (filePath: string, userId: string, pdf: Blob) => {
  const params = new URLSearchParams({ action: 'owner-upload-url', filePath, userId });
  const response = await fetch(`${edgeUrl()}?${params}`, { headers: await headers() });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.signedUrl) throw new Error(payload.error || 'Не удалось подготовить сохранение PDF');
  const upload = await fetch(String(payload.signedUrl), {
    method: 'PUT',
    body: pdf,
    headers: { 'Content-Type': 'application/pdf' },
  });
  if (!upload.ok) throw new Error(`Не удалось сохранить PDF: HTTP ${upload.status}`);
};
