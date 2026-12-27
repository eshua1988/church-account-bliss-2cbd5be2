import { supabase } from '@/integrations/supabase/client';
import type { Notification } from '@/hooks/useNotifications';

/** Load the entire archive, not the 500 notifications shown in the inbox. */
export const loadArchivedNotificationsForSync = async (userId: string, signal?: AbortSignal): Promise<Notification[]> => {
  const archived: Notification[] = [];
  for (let offset = 0; ; offset += 500) {
    let query = supabase.from('notifications').select('*').eq('user_id', userId)
      .not('metadata->>archived_at', 'is', null).order('id').range(offset, offset + 499);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (error) throw error;
    const page = (data || []) as Notification[];
    archived.push(...page.filter(item => Boolean(item.metadata?.archived_at)));
    if (page.length < 500) return archived;
  }
};
