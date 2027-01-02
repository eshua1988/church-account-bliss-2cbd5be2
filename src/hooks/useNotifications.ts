import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { retryTransientRequest } from '@/lib/retryTransientRequest';

export interface NotificationMetadata {
  transaction_id?: string;
  amount?: number;
  currency?: string;
  issued_to?: string;
  submitter_name?: string;
  department_name?: string;
  images_skipped?: boolean;
  pdf_path?: string;
  link_token?: string;
  archived_at?: string;
  archived_sheet_exported_at?: string;
  /** Hidden from ordinary notification tabs but retained in the ZIP/PDF archive. */
  archived_only?: boolean;
  [key: string]: unknown;
}

export interface Notification {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: string;
  is_read: boolean;
  metadata: NotificationMetadata | null;
  created_at: string;
}

const urlBase64ToUint8Array = (base64String: string) => {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }

  return outputArray;
};

const getPushBasePath = () => import.meta.env.BASE_URL || '/';

const ensurePushServiceWorker = async () => {
  const scopePath = getPushBasePath();
  const swUrl = new URL(`${scopePath.replace(/\/$/, '')}/sw.js`, window.location.origin).toString();
  // Always go through register so an installed app receives a worker update
  // even when this hook runs after the initial app bootstrap.
  return navigator.serviceWorker.register(swUrl, { scope: scopePath, updateViaCache: 'none' });
};

export const useNotifications = () => {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [hasPushSubscription, setHasPushSubscription] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission>(
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'denied'
  );
  const { user } = useAuth();
  const userId = user?.id;
  const currentUserId = useRef(userId);
  currentUserId.current = userId;
  const notificationFetch = useRef<{ userId: string; promise: Promise<void> } | null>(null);
  const [notificationsError, setNotificationsError] = useState<string | null>(null);
  const { toast } = useToast();

  const savePushSubscription = useCallback(async (subscription: PushSubscription) => {
    if (!user) return { ok: false, error: 'Пользователь не авторизован' };

    const subscriptionJson = subscription.toJSON();
    const endpoint = subscription.endpoint;
    const p256dh = subscriptionJson.keys?.p256dh;
    const auth = subscriptionJson.keys?.auth;

    if (!endpoint || !p256dh || !auth) {
      return { ok: false, error: 'Браузер не вернул ключи push-подписки' };
    }

    const metadata = {
      endpoint,
      p256dh,
      auth,
      user_agent: navigator.userAgent,
      saved_at: new Date().toISOString(),
    };

    const { data: existing } = await supabase
      .from('notifications')
      .select('id')
      .eq('user_id', user.id)
      .eq('type', 'push_subscription')
      .eq('message', endpoint)
      .limit(10);

    if (existing && existing.length > 0) {
      const [primary, ...duplicates] = existing;
      const { error: updateError } = await supabase
        .from('notifications')
        .update({
          is_read: true,
          metadata,
        })
        .eq('id', primary.id);

      if (duplicates.length > 0) {
        await supabase
          .from('notifications')
          .delete()
          .in('id', duplicates.map((row) => row.id));
      }

      if (updateError) {
        console.error('Push subscription update failed:', updateError);
        return { ok: false, error: updateError.message };
      }

      return { ok: true };
    }

    const { error } = await supabase
      .from('notifications')
      .insert({
        user_id: user.id,
        title: 'Push subscription',
        message: endpoint,
        type: 'push_subscription',
        is_read: true,
        metadata,
      });

    if (error) {
      console.error('Push subscription save failed:', error);
      return { ok: false, error: error.message };
    }

    return { ok: true };
  }, [user]);

  const sendTestPushNotification = useCallback(async (subscription: PushSubscription) => {
    if (!user) return;

    const { data, error } = await supabase.functions.invoke('send-push-notification', {
      body: {
        user_id: user.id,
        title: 'Push включён',
        message: 'Тестовое уведомление Church Accounting',
        url: getPushAppUrl(),
        endpoint: subscription.endpoint,
        force: true,
      },
    });

    if (error) {
      throw new Error(error.message || 'Тестовый push не отправлен');
    }

    if (!data || Number(data.sent || 0) < 1) {
      const firstFailure = Array.isArray(data?.failures) ? data.failures[0] : null;
      const details = firstFailure?.message ? `: ${firstFailure.message}` : '';
      throw new Error(`Сервер не отправил push на это устройство${details}`);
    }
  }, [user]);

  const showBrowserNotification = useCallback(async (notification: Notification) => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;

    const title = notification.title || 'Новое уведомление';
    const body = notification.message || '';
    const options: NotificationOptions = {
      body,
      tag: notification.id,
      icon: `${import.meta.env.BASE_URL}Kosciol.ico.png`,
      badge: `${import.meta.env.BASE_URL}Kosciol.ico.png`,
      data: { notificationId: notification.id, url: window.location.href },
    };

    try {
      if ('serviceWorker' in navigator) {
        const registration = await ensurePushServiceWorker();
        await registration.showNotification(title, options);
      } else {
        new Notification(title, options);
      }
    } catch (error) {
      console.warn('Browser notification failed:', error);
    }
  }, []);

  const queueServerPushFallback = useCallback((notification: Notification) => {
    if (!user || typeof window === 'undefined') return;
    if (notification.metadata?.push_sent_at) return;

    window.setTimeout(async () => {
      try {
        const { data: latestNotification } = await supabase
          .from('notifications')
          .select('id, metadata')
          .eq('id', notification.id)
          .single();

        const metadata = latestNotification?.metadata as NotificationMetadata | null | undefined;
        if (metadata?.push_sent_at) return;

        await supabase.functions.invoke('send-push-notification', {
          body: {
            notification_id: notification.id,
            url: getPushAppUrl(),
          },
        });
      } catch (error) {
        console.warn('Push fallback failed:', error);
      }
    }, 2500);
  }, [user]);

  const enablePushNotifications = useCallback(async () => {
    {
      if (!user) return 'denied' as NotificationPermission;

      if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        toast({
          title: 'Push недоступен',
          description: 'Этот браузер не поддерживает push-уведомления.',
          variant: 'destructive',
        });
        return 'denied' as NotificationPermission;
      }

      const permission = await Notification.requestPermission();
      setPushPermission(permission);

      if (permission !== 'granted') {
        toast({
          title: 'Push уведомления не включены',
          description: 'Разрешите уведомления в настройках браузера.',
          variant: 'destructive',
        });
        return permission;
      }

      try {
        const vapidPublicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
        if (!vapidPublicKey) {
          toast({
            title: 'Push разрешен',
            description: 'Нужно добавить VAPID ключ для отправки push на устройство.',
            variant: 'destructive',
          });
          return permission;
        }

        const registration = await ensurePushServiceWorker();
        const existingSubscription = await registration.pushManager.getSubscription();
        const subscription = existingSubscription || await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
        const saved = await savePushSubscription(subscription);
        if (!saved.ok) throw new Error(saved.error || 'Could not save push subscription');

        setHasPushSubscription(true);
        await sendTestPushNotification(subscription);
        toast({
          title: 'Push уведомления включены',
          description: 'Новые уведомления будут приходить на это устройство.',
        });
      } catch (error) {
        console.error('Push subscription failed:', error);
        toast({
          title: 'Push не включился',
          description: error instanceof Error ? error.message : 'Не удалось сохранить подписку устройства. Попробуйте еще раз.',
          variant: 'destructive',
        });
      }

      return permission;
    }
  }, [toast, user, savePushSubscription, sendTestPushNotification]);

  useEffect(() => {
    if (!user || typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) return;

    ensurePushServiceWorker()
      .then((registration) => registration.pushManager.getSubscription())
      .then(async (subscription) => {
        setHasPushSubscription(Boolean(subscription));
        if (subscription) {
          const saved = await savePushSubscription(subscription);
          setHasPushSubscription(saved.ok);
        }
      })
      .catch(() => setHasPushSubscription(false));
  }, [user, savePushSubscription]);

  const fetchNotifications = useCallback((): Promise<void> => {
    if (!userId) {
      setNotifications([]);
      setUnreadCount(0);
      setNotificationsError(null);
      setIsLoading(false);
      return Promise.resolve();
    }
    if (notificationFetch.current?.userId === userId) return notificationFetch.current.promise;

    const promise = (async () => {
      try {
        const pageSize = 200;
        const typedNotifications: Notification[] = [];
        for (let offset = 0; ; offset += pageSize) {
          const data = await retryTransientRequest(async () => {
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 15000);
            try {
              const result = await supabase.from('notifications').select('*')
                .eq('user_id', userId).neq('type', 'push_subscription')
                .order('created_at', { ascending: false }).order('id', { ascending: false })
                .range(offset, offset + pageSize - 1).abortSignal(controller.signal);
              if (result.error) throw result.error;
              return (result.data || []) as Notification[];
            } catch (error) {
              if (controller.signal.aborted) throw new Error('Notification request timeout');
              throw error;
            } finally {
              window.clearTimeout(timer);
            }
          }, () => new Promise(resolve => window.setTimeout(resolve, 750)));
          if (currentUserId.current !== userId) return;
          const page = data || [];
          typedNotifications.push(...page.map(n => ({ ...n, metadata: n.metadata as NotificationMetadata | null })));
          if (page.length < pageSize) break;
        }
        if (currentUserId.current !== userId) return;
        setNotifications(typedNotifications);
        setUnreadCount(typedNotifications.filter(n => !n.is_read && !n.metadata?.archived_at).length);
        setNotificationsError(null);
      } catch (error) {
        if (currentUserId.current !== userId) return;
        console.warn('Не удалось загрузить уведомления:', error);
        setNotificationsError('Не удалось загрузить уведомления. Проверьте подключение и повторите попытку.');
      } finally {
        if (currentUserId.current === userId) setIsLoading(false);
      }
    })();
    notificationFetch.current = { userId, promise };
    void promise.finally(() => {
      if (notificationFetch.current?.promise === promise) notificationFetch.current = null;
    });
    return promise;
  }, [userId]);

  const markAsRead = useCallback(async (notificationId: string) => {
    try {
      const { error } = await supabase
        .from('notifications')
        .update({ is_read: true })
        .eq('id', notificationId);

      if (error) throw error;

      setNotifications(prev =>
        prev.map(n => (n.id === notificationId ? { ...n, is_read: true } : n))
      );
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch (error) {
      console.error('Error marking notification as read:', error);
    }
  }, []);

  const markAsUnread = useCallback(async (notificationId: string) => {
    try {
      const notification = notifications.find(item => item.id === notificationId);
      if (!notification || !notification.is_read) return;

      const { error } = await supabase
        .from('notifications')
        .update({ is_read: false })
        .eq('id', notificationId);

      if (error) throw error;

      setNotifications(prev =>
        prev.map(item => (item.id === notificationId ? { ...item, is_read: false } : item))
      );
      if (!notification.metadata?.archived_at) {
        setUnreadCount(prev => prev + 1);
      }
    } catch (error) {
      console.error('Error marking notification as unread:', error);
    }
  }, [notifications]);

  const markAllAsRead = useCallback(async () => {
    if (!user) return;

    try {
      const { error } = await supabase
        .from('notifications')
        .update({ is_read: true })
        .eq('user_id', user.id)
        .eq('is_read', false)
        .neq('type', 'push_subscription');

      if (error) throw error;

      setNotifications(prev => prev.map(n => ({ ...n, is_read: true })));
      setUnreadCount(0);
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
    }
  }, [user]);

  const deleteNotification = useCallback(async (notificationId: string) => {
    try {
      const notification = notifications.find(n => n.id === notificationId);

      // An archived PDF is the source for a ZIP archive. Removing it from the
      // inbox must not destroy that archive entry; hide it from ordinary tabs
      // and leave final deletion to the archive's own delete action.
      if (notification?.metadata?.archived_at) {
        const metadata = { ...notification.metadata, archived_only: true };
        const { error } = await supabase
          .from('notifications')
          .update({ metadata })
          .eq('id', notificationId);
        if (error) throw error;
        setNotifications(prev => prev.map(item => item.id === notificationId ? { ...item, metadata } : item));
        if (!notification.is_read) setUnreadCount(prev => Math.max(0, prev - 1));
        return;
      }
      
      const { error } = await supabase
        .from('notifications')
        .delete()
        .eq('id', notificationId);

      if (error) throw error;

      setNotifications(prev => prev.filter(n => n.id !== notificationId));
      if (notification && !notification.is_read) {
        setUnreadCount(prev => Math.max(0, prev - 1));
      }
    } catch (error) {
      console.error('Error deleting notification:', error);
    }
  }, [notifications]);

  const clearAllNotifications = useCallback(async () => {
    if (!user) return;

    try {
      const activeIds = notifications
        .filter(notification => !notification.metadata?.archived_at)
        .map(notification => notification.id);
      if (activeIds.length === 0) return;

      const { error } = await supabase
        .from('notifications')
        .delete()
        .eq('user_id', user.id)
        .in('id', activeIds);

      if (error) throw error;

      setNotifications(prev => prev.filter(notification => notification.metadata?.archived_at));
      setUnreadCount(0);
    } catch (error) {
      console.error('Error clearing notifications:', error);
    }
  }, [notifications, user]);

  // Initial fetch
  useEffect(() => {
    fetchNotifications();
  }, [fetchNotifications]);

  // Realtime is the normal delivery channel. The 30-second query is only a
  // fallback when that channel is unavailable.
  useEffect(() => {
    if (!user) return;

    let poll: ReturnType<typeof setInterval> | null = null;
    const stopPolling = () => {
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
    };
    const startPolling = () => {
      if (poll) return;
      void fetchNotifications();
      poll = setInterval(() => void fetchNotifications(), 30_000);
    };

    // Unique channel name per user prevents multi-device conflicts
    const channel = supabase
      .channel(`notifications-${user.id}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${user.id}`,
        },
        async (payload) => {
          // Fetch full notification data including metadata (Realtime may not include JSONB fields)
          const { data: fullNotif } = await supabase
            .from('notifications')
            .select('*')
            .eq('id', payload.new.id)
            .single();

          const newNotification = (fullNotif || payload.new) as Notification;
          if (newNotification.type === 'push_subscription') return;
          setNotifications(prev => [newNotification, ...prev.filter(n => n.id !== newNotification.id)]);
          setUnreadCount(prev => prev + 1);
          
          // Show toast for new notification
          toast({
            title: newNotification.title,
            description: newNotification.message,
          });
          showBrowserNotification(newNotification);
          queueServerPushFallback(newNotification);
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${user.id}`,
        },
        async (payload) => {
          // Fetch fresh data because Realtime may not include JSONB fields in UPDATE payload
          const { data: updatedNotif } = await supabase
            .from('notifications')
            .select('*')
            .eq('id', payload.new.id)
            .single();
          if (updatedNotif) {
            setNotifications(prev =>
              prev.map(n => n.id === updatedNotif.id ? (updatedNotif as Notification) : n)
            );
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'DELETE',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${user.id}`,
        },
        (payload) => {
          const deletedId = payload.old.id;
          setNotifications(prev => {
            const deleted = prev.find(n => n.id === deletedId);
            if (deleted && !deleted.is_read) {
              setUnreadCount(c => Math.max(0, c - 1));
            }
            return prev.filter(n => n.id !== deletedId);
          });
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          stopPolling();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          console.warn('Realtime: notifications subscription issue, falling back to polling');
          startPolling();
        }
      });

    return () => {
      supabase.removeChannel(channel);
      stopPolling();
    };
  }, [user, toast, fetchNotifications, showBrowserNotification, queueServerPushFallback, hasPushSubscription]);

  return {
    notifications,
    unreadCount,
    isLoading,
    notificationsError,
    markAsRead,
    markAsUnread,
    markAllAsRead,
    deleteNotification,
    clearAllNotifications,
    refetch: fetchNotifications,
    pushPermission,
    hasPushSubscription,
    enablePushNotifications,
  };
};
