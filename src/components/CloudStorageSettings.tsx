import { useEffect, useRef, useState } from 'react';
import { CircleHelp, Cloud, ExternalLink, Link2, Loader2, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  CLOUD_PROVIDER_LABELS,
  CloudConnection,
  CloudProvider,
  isCloudEnabledOnDevice,
  loadCloudConnections,
  saveCloudConnections,
} from '@/lib/cloudStorage';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/contexts/AuthContext';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { supabase } from '@/integrations/supabase/client';
import { useIsMobile } from '@/hooks/use-mobile';
import { syncNotificationArchivesToCloud } from '@/lib/cloudArchiveSync';
import { loadArchivedNotificationsForSync } from '@/lib/archiveSyncNotifications';
import { loadArchiveExportYear, normaliseArchiveExportYear, saveArchiveExportYear } from '@/lib/archiveExportYear';
import { getNotificationArchiveYear } from '@/lib/archiveFolders';

const HELP_CONTENT: Record<CloudProvider, { title: string; steps: string[] }> = {
  google_drive: {
    title: 'Подключение Google Drive',
    steps: [
      'Создайте папку на Google Drive и вставьте сюда ссылку на неё.',
      'В Google Cloud включите Google Drive API.',
      'Создайте OAuth 2.0 Client ID типа «Веб-приложение».',
      'В разрешённые источники JavaScript добавьте https://eshua1988.github.io.',
      'Если приложение тестируется, добавьте свой email в «Получатели → Тестовые пользователи».',
      'Вставьте Client ID и нажмите «Подключить Google Drive». Пароль Google вводить не нужно.',
    ],
  },
  onedrive: {
    title: 'Подключение OneDrive',
    steps: [
      'Создайте папку OneDrive и вставьте общую ссылку на неё.',
      'В Microsoft Entra зарегистрируйте приложение и разрешите Microsoft Graph Files.ReadWrite.',
      'Получите OAuth access token и вставьте его в поле подключения.',
      'Сохраните подключение. При ошибке 401 получите новый токен.',
    ],
  },
  dropbox: {
    title: 'Подключение Dropbox',
    steps: [
      'Создайте приложение в Dropbox App Console.',
      'Разрешите files.content.write и files.metadata.read.',
      'Создайте access token и укажите путь к папке, например /Church Accounting.',
      'Сохраните подключение. Архивы с одинаковым именем будут обновляться.',
    ],
  },
  webdav: {
    title: 'Подключение WebDAV / Nextcloud',
    steps: [
      'Укажите полный WebDAV URL вашего облака.',
      'Укажите путь к папке для ZIP-архивов.',
      'Введите логин и пароль приложения, а не основной пароль аккаунта.',
      'На сервере WebDAV должен быть разрешён CORS для домена приложения.',
    ],
  },
};

const withoutSecrets = (connection: CloudConnection): CloudConnection => {
  const {
    accessToken: _accessToken,
    accessTokenExpiresAt: _accessTokenExpiresAt,
    deviceEnabled: _deviceEnabled,
    password: _password,
    ...safe
  } = connection;
  return safe;
};

const createConnection = (provider: CloudProvider): CloudConnection => ({
  id: crypto.randomUUID(),
  provider,
  name: CLOUD_PROVIDER_LABELS[provider],
  enabled: true,
  folderPath: 'Church Accounting',
});

export const CloudStorageSettings = () => {
  const [connections, setConnections] = useState<CloudConnection[]>(loadCloudConnections);
  const [newProvider, setNewProvider] = useState<CloudProvider>('google_drive');
  const [helpProvider, setHelpProvider] = useState<CloudProvider | null>(null);
  const [loadingConnections, setLoadingConnections] = useState(true);
  const [mobileEditingId, setMobileEditingId] = useState<string | null>(null);
  const [syncingConnectionId, setSyncingConnectionId] = useState<string | null>(null);
  const [archiveExportYear, setArchiveExportYear] = useState(loadArchiveExportYear);
  const [archiveYears, setArchiveYears] = useState<number[] | null>(null);
  const [archiveYearsError, setArchiveYearsError] = useState(false);
  const { toast } = useToast();
  const { user } = useAuth();
  const isMobile = useIsMobile();
  const loadedRemoteFor = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    setArchiveYears(null);
    setArchiveYearsError(false);
    if (!user?.id) return () => { active = false; };
    void loadArchivedNotificationsForSync(user.id).then(items => {
      if (!active) return;
      const years = [...new Set(items.map(item => Number(item.metadata?.archive_year) || getNotificationArchiveYear(item)))].sort((a, b) => b - a);
      setArchiveYears(years);
    }).catch(() => {
      if (active) setArchiveYearsError(true);
    });
    return () => { active = false; };
  }, [user?.id]);

  const effectiveArchiveYear = archiveYears?.includes(archiveExportYear)
    ? archiveExportYear
    : archiveYears?.includes(new Date().getFullYear())
      ? new Date().getFullYear()
      : archiveYears?.[0];

  useEffect(() => {
    if (!user) {
      setLoadingConnections(false);
      return;
    }
    if (loadedRemoteFor.current === user.id) return;
    loadedRemoteFor.current = user.id;
    let active = true;

    const loadLatestConnections = async () => {
      setLoadingConnections(true);
      const { data } = await supabase.auth.getUser();
      if (!active) return;

      const latestUser = data.user || user;
      const remote = Array.isArray(latestUser.user_metadata?.cloud_connections)
        ? latestUser.user_metadata.cloud_connections as CloudConnection[]
        : [];

      if (remote.length > 0) {
        setConnections(current => {
          const localById = new Map(current.map(connection => [connection.id, connection]));
          const merged = remote.map(connection => ({
            ...connection,
            accessToken: localById.get(connection.id)?.accessToken,
            accessTokenExpiresAt: localById.get(connection.id)?.accessTokenExpiresAt,
            deviceEnabled: localById.get(connection.id)?.deviceEnabled,
            password: localById.get(connection.id)?.password,
          }));
          saveCloudConnections(merged);
          return merged;
        });
      }
      const savedExportYear = latestUser.user_metadata?.archive_export_year;
      if (savedExportYear != null) {
        setArchiveExportYear(saveArchiveExportYear(normaliseArchiveExportYear(savedExportYear)));
      }
      setLoadingConnections(false);
    };

    void loadLatestConnections();
    return () => {
      active = false;
    };
  }, [user]);

  const update = (id: string, patch: Partial<CloudConnection>) =>
    setConnections(prev => prev.map(connection => connection.id === id ? { ...connection, ...patch } : connection));

  const loadGoogleIdentity = () => new Promise<void>((resolve, reject) => {
    if ((window as any).google?.accounts?.oauth2) {
      resolve();
      return;
    }
    const existing = document.querySelector<HTMLScriptElement>('script[data-google-identity]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Не удалось загрузить Google OAuth')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.googleIdentity = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Не удалось загрузить Google OAuth'));
    document.head.appendChild(script);
  });

  const connectGoogleDrive = async (connection: CloudConnection) => {
    if (!connection.clientId?.trim()) {
      toast({ title: 'Укажите Google OAuth Client ID', variant: 'destructive' });
      return;
    }
    try {
      await loadGoogleIdentity();
      const client = (window as any).google.accounts.oauth2.initTokenClient({
        client_id: connection.clientId.trim(),
        scope: 'https://www.googleapis.com/auth/drive',
        callback: (response: { access_token?: string; expires_in?: number; error?: string; error_description?: string }) => {
          if (!response.access_token) {
            toast({
              title: 'Google Drive не подключён',
              description: response.error_description || response.error || 'Авторизация отменена',
              variant: 'destructive',
            });
            return;
          }
          const next = connections.map(item =>
            item.id === connection.id
              ? {
                  ...item,
                  deviceEnabled: true,
                  accessToken: response.access_token,
                  accessTokenExpiresAt: Date.now() + Math.max(0, (response.expires_in || 3600) - 60) * 1000,
                }
              : item,
          );
          setConnections(next);
          setMobileEditingId(null);
          void persist(next, 'Google Drive подключён');
        },
      });
      client.requestAccessToken({ prompt: '' });
    } catch (error) {
      toast({
        title: 'Ошибка Google OAuth',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  };

  const persist = async (nextConnections = connections, message = 'Настройки облака сохранены') => {
    saveCloudConnections(nextConnections);
    if (user) {
      const { error } = await supabase.auth.updateUser({
        data: { cloud_connections: nextConnections.map(withoutSecrets) },
      });
      if (error) {
        toast({ title: 'Не удалось сохранить настройки в профиле', description: error.message, variant: 'destructive' });
        return;
      }
    }
    toast({ title: message });
    setMobileEditingId(null);
  };

  const saveArchiveYear = async (value: string) => {
    const year = saveArchiveExportYear(normaliseArchiveExportYear(value));
    setArchiveExportYear(year);
    if (user) {
      const { error } = await supabase.auth.updateUser({ data: { archive_export_year: year } });
      if (error) {
        toast({ title: 'Не удалось сохранить год экспорта', description: error.message, variant: 'destructive' });
        return;
      }
    }
    toast({ title: 'Год ZIP-архива сохранён', description: `По умолчанию будет выгружаться архив за ${year} год.` });
  };

  const remove = (id: string) => {
    const next = connections.filter(item => item.id !== id);
    setConnections(next);
    void persist(next, 'Облако удалено');
  };

  const openArchiveFolder = (connection: CloudConnection) => {
    const folderUrl = connection.folderUrl?.trim();
    if (!folderUrl) {
      toast({ title: 'Укажите ссылку на папку', description: 'Добавьте ссылку на папку, в которую выгружаются ZIP-архивы.', variant: 'destructive' });
      return;
    }
    try {
      const url = new URL(folderUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Unsupported protocol');
      window.open(url.toString(), '_blank', 'noopener,noreferrer');
    } catch {
      toast({ title: 'Некорректная ссылка на папку', variant: 'destructive' });
    }
  };

  const connectThisDevice = (connection: CloudConnection) => {
    if (connection.provider === 'google_drive') {
      void connectGoogleDrive(connection);
      return;
    }
    setMobileEditingId(connection.id);
    setHelpProvider(connection.provider);
    window.setTimeout(() => {
      document.getElementById(`cloud-connection-${connection.id}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }, 150);
  };

  const disconnectThisDevice = (connection: CloudConnection) => {
    const next = connections.map(item =>
      item.id === connection.id
        ? {
            ...item,
            accessToken: undefined,
            accessTokenExpiresAt: undefined,
            deviceEnabled: false,
            password: undefined,
          }
        : item,
    );
    setConnections(next);
    saveCloudConnections(next);
    toast({ title: `${connection.name} отключено на этом телефоне` });
  };

  const syncZipArchives = async (connection: CloudConnection) => {
    if (!user) {
      toast({ title: 'Войдите в аккаунт для синхронизации ZIP-архивов', variant: 'destructive' });
      return;
    }

    if (effectiveArchiveYear == null) {
      toast({ title: 'Нет доступного года ZIP-архива', description: 'Проверьте наличие архивных PDF и подключение к сети.', variant: 'destructive' });
      return;
    }

    setSyncingConnectionId(connection.id);
    try {
      // The archive helper reads connection details from local storage. Keep it in
      // sync with fields that may have just been edited before the button click.
      saveCloudConnections(connections);
      const archived = await loadArchivedNotificationsForSync(user.id);
      const result = await syncNotificationArchivesToCloud(archived, connection.id, undefined, undefined, effectiveArchiveYear);
      if (result.errors.length > 0) throw new Error(result.errors.join('\n'));

      toast({
        title: result.uploaded > 0 ? 'ZIP-архивы синхронизированы' : 'Синхронизация пропущена',
        description: result.uploaded > 0
          ? `Загружено ZIP-файлов за ${effectiveArchiveYear} год: ${result.uploaded}`
          : ('skipReason' in result ? result.skipReason : 'Нет подключённого облачного хранилища.'),
      });
    } catch (error) {
      toast({
        title: 'Не удалось синхронизировать ZIP-архивы',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setSyncingConnectionId(null);
    }
  };

  const addCloud = () => {
    const connection = createConnection(newProvider);
    setConnections(prev => [...prev, connection]);
    if (isMobile) setMobileEditingId(connection.id);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-primary/25 bg-primary/5 p-4">
        <label className="block space-y-2">
          <span className="text-sm font-semibold">Год ZIP-архива</span>
          <Select value={effectiveArchiveYear == null ? '' : String(effectiveArchiveYear)} onValueChange={(value) => void saveArchiveYear(value)} disabled={!archiveYears?.length}>
            <SelectTrigger className="max-w-xs bg-background">
              <SelectValue placeholder={archiveYearsError ? 'Не удалось загрузить годы' : archiveYears === null ? 'Загрузка…' : 'Нет архивных PDF'} />
            </SelectTrigger>
            <SelectContent>
              {(archiveYears || []).map(year => (
                <SelectItem key={year} value={String(year)}>{year}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <p className="mt-2 text-xs text-muted-foreground">
          Показаны только годы, за которые есть архивные PDF. Если сохранённый год недоступен, выбран текущий год или последний год с файлами.
        </p>
      </div>

      <div className={`${isMobile && connections.length > 0 ? 'hidden' : 'flex'} flex-col gap-2 sm:flex-row`}>
        <Select value={newProvider} onValueChange={(value) => setNewProvider(value as CloudProvider)}>
          <SelectTrigger className="sm:max-w-xs">
            <SelectValue placeholder="Выберите облако" />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(CLOUD_PROVIDER_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="button" className="gap-2" onClick={addCloud}>
          <Plus className="h-4 w-4" />
          Добавить облако
        </Button>
      </div>

      {isMobile && loadingConnections && (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-primary/25 bg-primary/5 p-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Загрузка подключённых облаков…
        </div>
      )}

      {isMobile && !loadingConnections && connections.length > 0 && (
        <div className="space-y-2 rounded-xl border border-primary/25 bg-primary/5 p-3">
          <div>
            <p className="text-sm font-semibold">Подключённые облака</p>
            <p className="text-xs text-muted-foreground">Доступ к облаку на этом телефоне</p>
          </div>
          {connections.map(connection => {
            const connected = isCloudEnabledOnDevice(connection);
            return (
              <div key={connection.id} className="flex items-center justify-between gap-3 rounded-lg bg-card px-3 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className={connected ? "h-2.5 w-2.5 flex-shrink-0 rounded-full bg-green-500" : "h-2.5 w-2.5 flex-shrink-0 rounded-full bg-amber-500"} />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{connection.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {connected ? 'Подключено на телефоне' : 'Требуется подключение'}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={connected ? 'outline' : 'default'}
                  className={connected ? 'flex-shrink-0 text-destructive hover:text-destructive' : 'flex-shrink-0'}
                  onClick={() => connected ? disconnectThisDevice(connection) : connectThisDevice(connection)}
                >
                  {connected ? 'Отключить' : 'Подключить'}
                </Button>
              </div>
            );
          })}
        </div>
      )}

      {!loadingConnections && connections.length === 0 && (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-muted-foreground">
          <Cloud className="mx-auto mb-2 h-8 w-8 opacity-50" />
          Облачные хранилища ещё не добавлены
        </div>
      )}

      {connections.map(connection => (!isMobile || connections.length === 0 || mobileEditingId === connection.id) && (
        <div id={`cloud-connection-${connection.id}`} key={connection.id} className="space-y-3 rounded-xl border border-border p-4">
          <div className="flex items-center gap-3">
            <Cloud className="h-5 w-5 text-primary" />
            <Input
              value={connection.name}
              onChange={(event) => update(connection.id, { name: event.target.value })}
              placeholder="Название подключения"
            />
            <Switch checked={connection.enabled} onCheckedChange={(enabled) => update(connection.id, { enabled })} />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setHelpProvider(connection.provider)}
              aria-label={`Инструкция: ${CLOUD_PROVIDER_LABELS[connection.provider]}`}
              title="Инструкция по подключению"
            >
              <CircleHelp className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => openArchiveFolder(connection)}
              disabled={!connection.folderUrl?.trim()}
              aria-label="Открыть папку ZIP-архивов в облаке"
              title="Открыть папку ZIP-архивов"
            >
              <ExternalLink className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => void syncZipArchives(connection)}
              disabled={!connection.enabled || syncingConnectionId === connection.id || effectiveArchiveYear == null}
              aria-label="Синхронизировать ZIP-архивы"
              title="Синхронизировать ZIP-архивы"
            >
              <RefreshCw className={`h-4 w-4 ${syncingConnectionId === connection.id ? 'animate-spin' : ''}`} />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => void persist()}
              aria-label="Сохранить облако"
              title="Сохранить"
            >
              <Save className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-destructive hover:text-destructive"
              onClick={() => remove(connection.id)}
              aria-label="Удалить облако"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>

          {connection.provider === 'google_drive' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input className="sm:col-span-2" value={connection.folderUrl || ''} onChange={(e) => update(connection.id, { folderUrl: e.target.value })} placeholder="Ссылка на папку Google Drive" />
              <Input className="sm:col-span-2" value={connection.clientId || ''} onChange={(e) => update(connection.id, { clientId: e.target.value })} placeholder="Google OAuth Client ID (*.apps.googleusercontent.com)" />
              <Button type="button" variant="outline" className="gap-2 sm:col-span-2" onClick={() => connectGoogleDrive(connection)}>
                <Link2 className="h-4 w-4" />
                {connection.accessToken ? 'Переподключить Google Drive' : 'Подключить Google Drive'}
              </Button>
              <p className="text-xs text-muted-foreground sm:col-span-2">
                {connection.accessToken
                  ? 'Авторизация получена. Если появится ошибка 401, подключите Google Drive повторно.'
                  : 'На этом устройстве Google Drive ещё не подключён. Пароль вводить не нужно — вход откроется в официальном окне Google.'}
              </p>
            </div>
          )}
          {connection.provider === 'onedrive' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input className="sm:col-span-2" value={connection.folderUrl || ''} onChange={(e) => update(connection.id, { folderUrl: e.target.value })} placeholder="Ссылка на папку OneDrive" />
              <Input type="password" value={connection.accessToken || ''} onChange={(e) => update(connection.id, { accessToken: e.target.value })} placeholder="OAuth access token" />
              <Input value={connection.folderPath || ''} onChange={(e) => update(connection.id, { folderPath: e.target.value })} placeholder="Путь к папке, если ссылка не указана" />
            </div>
          )}
          {connection.provider === 'dropbox' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input type="password" value={connection.accessToken || ''} onChange={(e) => update(connection.id, { accessToken: e.target.value })} placeholder="OAuth access token" />
              <Input value={connection.folderPath || ''} onChange={(e) => update(connection.id, { folderPath: e.target.value })} placeholder="Путь к папке" />
            </div>
          )}
          {connection.provider === 'webdav' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input value={connection.baseUrl || ''} onChange={(e) => update(connection.id, { baseUrl: e.target.value })} placeholder="https://cloud.example.com/remote.php/dav/files/user" />
              <Input value={connection.folderPath || ''} onChange={(e) => update(connection.id, { folderPath: e.target.value })} placeholder="Путь к папке" />
              <Input value={connection.username || ''} onChange={(e) => update(connection.id, { username: e.target.value })} placeholder="Логин" />
              <Input type="password" value={connection.password || ''} onChange={(e) => update(connection.id, { password: e.target.value })} placeholder="Пароль приложения" />
            </div>
          )}
        </div>
      ))}

      <p className="text-xs text-muted-foreground">
        Названия, ссылки и Client ID синхронизируются между устройствами. OAuth-токены и пароли хранятся только на устройстве, где выполнено подключение.
      </p>

      <Dialog open={helpProvider !== null} onOpenChange={(open) => !open && setHelpProvider(null)}>
        <DialogContent className="max-w-lg">
          {helpProvider && (
            <>
              <DialogHeader>
                <DialogTitle>{HELP_CONTENT[helpProvider].title}</DialogTitle>
              </DialogHeader>
              <ol className="space-y-3 text-sm">
                {HELP_CONTENT[helpProvider].steps.map((step, index) => (
                  <li key={step} className="flex gap-3">
                    <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                      {index + 1}
                    </span>
                    <span className="pt-0.5 text-muted-foreground">{step}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
};
