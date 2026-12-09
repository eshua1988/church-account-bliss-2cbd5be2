import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isR2Configured, listR2Objects } from "../_shared/r2.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

// Older uploads used named/month folders instead of a UUID document folder.
// Every candidate must still remain below the requesting owner's UUID prefix.
const pdfPathPattern = /^[0-9a-f-]+\/.+\.pdf$/i;
const pathFromMetadata = (metadata: Record<string, unknown> | null | undefined) => {
  const paths = [metadata?.pdf_path, metadata?.source_pdf_path];
  const receipts = Array.isArray(metadata?.receipts) ? metadata.receipts : [];
  for (const receipt of receipts) {
    if (receipt && typeof receipt === 'object') paths.push((receipt as Record<string, unknown>).pdf_path);
  }
  return paths.filter((path): path is string => typeof path === 'string' && path.length > 0);
};

async function listLegacyObjects(supabase: ReturnType<typeof createClient>, prefix: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  const { data, error } = await supabase.storage.from('documents').list(prefix, { limit: 1000 });
  if (error) throw error;
  const results: string[] = [];
  for (const item of data || []) {
    const path = `${prefix}/${item.name}`;
    if (item.id) results.push(path);
    else results.push(...await listLegacyObjects(supabase, path, depth + 1));
  }
  return results;
}

// Recovery task protocol v2: scanning a long-lived account can require several paginated R2 and Storage
// requests.  Keep that work off the browser request: a gateway timeout has no
// opportunity to add CORS headers, which Chrome then reports as a CORS error.
async function recoverPdfNotifications(supabase: ReturnType<typeof createClient>, userId: string) {
  const [{ data: notifications, error: notificationsError }, { data: archiveEntries, error: archiveError }] = await Promise.all([
    supabase.from('notifications').select('metadata').eq('user_id', userId),
    supabase.from('pdf_archive_entries').select('source_pdf_path, type, amount, currency, department_name, basis, issued_to, document_date').eq('user_id', userId).not('source_pdf_path', 'is', null),
  ]);
  if (notificationsError) throw notificationsError;
  if (archiveError) throw archiveError;

  const knownPaths = new Set((notifications || []).flatMap(({ metadata }) => pathFromMetadata(metadata as Record<string, unknown> | null)));
  const archiveByPath = new Map((archiveEntries || []).flatMap((entry: any) => entry.source_pdf_path ? [[String(entry.source_pdf_path), entry]] : []));
  const insertMissing = async (candidates: Map<string, 'archive' | 'legacy' | 'r2'>) => {
    const recovered = [...candidates.entries()]
    .filter(([path]) => !knownPaths.has(path))
    .map(([pdfPath, source]) => {
      const archive = archiveByPath.get(pdfPath);
      const fileName = pdfPath.split('/').pop() || 'document.pdf';
      return {
        user_id: userId,
        title: archive?.type === 'income' ? 'Восстановленный приходный ордер' : 'Восстановленный расходный ордер',
        message: archive?.issued_to ? `PDF восстановлен: ${archive.issued_to}` : `PDF восстановлен из ${source === 'r2' ? 'R2' : 'архивного хранилища'}.`,
        type: archive?.type === 'income' ? 'deposit' : 'payout',
        is_read: false,
        metadata: {
          pdf_path: pdfPath,
          file_name: fileName,
          images_skipped: true,
          recovered_at: new Date().toISOString(),
          recovered_source: source,
          ...(archive ? {
            amount: archive.amount,
            currency: archive.currency,
            department_name: archive.department_name,
            basis: archive.basis,
            issued_to: archive.issued_to,
            document_date: archive.document_date,
          } : {}),
        },
      };
    });

    // Keep individual inserts small for accounts with many historical PDFs.
    for (let offset = 0; offset < recovered.length; offset += 250) {
      const { error } = await supabase.from('notifications').insert(recovered.slice(offset, offset + 250));
      if (error) throw error;
    }
    recovered.forEach((notification) => knownPaths.add(notification.metadata.pdf_path));
    return recovered.length;
  };

  // Archive rows are the authoritative historical index.  They are much
  // faster to query than object storage and include pre-R2 PDFs (such as the
  // missing September documents) together with their accounting metrics.
  const archiveCandidates = new Map<string, 'archive'>();
  for (const path of archiveByPath.keys()) archiveCandidates.set(path, 'archive');
  const archiveRecovered = await insertMissing(archiveCandidates);

  const [legacyPaths, r2Paths] = await Promise.all([
    listLegacyObjects(supabase, userId),
    isR2Configured() ? listR2Objects(`${userId}/`) : Promise.resolve([]),
  ]);
  const storageCandidates = new Map<string, 'legacy' | 'r2'>();
  for (const path of legacyPaths) if (pdfPathPattern.test(path)) storageCandidates.set(path, 'legacy');
  for (const path of r2Paths) if (pdfPathPattern.test(path)) storageCandidates.set(path, 'r2');
  const storageRecovered = await insertMissing(storageCandidates);
  console.log(`Recovered ${archiveRecovered + storageRecovered} PDF notifications from ${archiveCandidates.size} archive rows and ${storageCandidates.size} stored PDFs.`);
}

Deno.serve(async (req) => {
  try {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    const authorization = req.headers.get('authorization') || '';
    if (!authorization.startsWith('Bearer ')) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const { data: authData, error: authError } = await supabase.auth.getUser(authorization.slice('Bearer '.length));
    if (authError || !authData.user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    EdgeRuntime.waitUntil(
      recoverPdfNotifications(supabase, authData.user.id).catch((error) =>
        console.error('Failed to restore PDF notifications:', error),
      ),
    );
    return new Response(JSON.stringify({ started: true }), {
      status: 202,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Failed to restore PDF notifications:', error);
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
});
