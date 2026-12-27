CREATE TABLE public.pdf_sheet_archive_sync_state (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  export_id uuid NOT NULL REFERENCES public.google_sheet_exports(id) ON DELETE CASCADE,
  configuration text NOT NULL,
  files jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(files) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, export_id)
);
ALTER TABLE public.pdf_sheet_archive_sync_state ENABLE ROW LEVEL SECURITY;
CREATE POLICY pdf_sheet_sync_owner ON public.pdf_sheet_archive_sync_state FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id AND EXISTS (
    SELECT 1 FROM public.google_sheet_exports e WHERE e.id = export_id AND e.user_id = auth.uid() AND e.export_type = 'pdf'
  ));
REVOKE ALL ON public.pdf_sheet_archive_sync_state FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pdf_sheet_archive_sync_state TO authenticated;

-- Preserve concurrent notification edits and do not mark a newer archive version
-- as uploaded when the ZIP was built from an older snapshot.
CREATE OR REPLACE FUNCTION public.mark_pdf_cloud_synced(p_notification_id uuid, p_archived_at text, p_synced_at timestamptz, p_pdf_path text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.notifications SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
    'cloud_archive_synced_at', p_synced_at, 'cloud_archive_format', 'yearly-v1',
    'cloud_archive_pdf_path', p_pdf_path, 'cloud_archive_source_archived_at', p_archived_at
  ) WHERE id = p_notification_id AND user_id = auth.uid() AND metadata->>'archived_at' = p_archived_at
    AND coalesce(metadata->>'pdf_path', '') = p_pdf_path;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.mark_pdf_cloud_synced(uuid, text, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_pdf_cloud_synced(uuid, text, timestamptz, text) TO authenticated;
