// Old clients inserted four unlabelled values directly into the sheet. That
// layout conflicts with the configured PDF export and shifts existing rows.
// Archive through the current application, which saves the document first and
// then uses the single structured sheets-export path.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-user-token, x-client-info, apikey, content-type, x-supabase-api-version, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve((request) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  return new Response(JSON.stringify({ error: 'Обновите приложение и повторите архивацию PDF.' }), {
    status: 410,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
});
