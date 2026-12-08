import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';
import { Loader2, CheckCircle2, AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function BankCallback() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');
  const [message, setMessage] = useState('Обработка авторизации банка...');
  const [imported, setImported] = useState(0);
  const [bankName, setBankName] = useState('');

  useEffect(() => {
    const code  = searchParams.get('code');
    const error = searchParams.get('error');
    const stateParam = searchParams.get('state');

    // Decode bank_name and user_id from state (format: JSON { user_id, bank_name })
    let decodedBankName = '';
    let stateUserId = '';
    if (stateParam) {
      try {
        const parsed = JSON.parse(stateParam);
        decodedBankName = parsed.bank_name || '';
        stateUserId = parsed.user_id || '';
      } catch {
        // state is not JSON — legacy format (just user_id)
        stateUserId = stateParam;
      }
    }
    setBankName(decodedBankName || 'Банк');

    if (error) {
      setStatus('error');
      setMessage('Авторизация отклонена: ' + (searchParams.get('error_description') || error));
      return;
    }
    if (!code) {
      setStatus('error');
      setMessage('Код авторизации не получен');
      return;
    }

    completeAuth(code, decodedBankName, stateUserId);
  }, []);

  async function completeAuth(code: string, resolvedBankName: string, fallbackUserId: string) {
    try {
      setMessage('Получение токена доступа...');
      const supabaseUrl = (supabase as any).supabaseUrl as string;
      const supabaseKey = (supabase as any).supabaseKey as string;

      // Get user session to pass user_id and real access token
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token || !session.user) {
        setStatus('error');
        setMessage('Сессия приложения завершена. Войдите в приложение и повторите подключение банка.');
        return;
      }
      const accessToken = session.access_token;
      // The user from the signed-in application session is authoritative.
      const userId = session.user.id;
      console.log('[BankCallback] userId:', userId, 'bank:', resolvedBankName, 'hasSession:', !!session);

      console.log('[BankCallback] calling banking-auth-complete with:', { code: code?.slice(0, 10) + '...', user_id: userId, bank_name: resolvedBankName });

      const res = await fetch(`${supabaseUrl}/functions/v1/banking-auth-complete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': supabaseKey,
        },
        // Do not send a browser JWT in Authorization. Supabase Gateway can
        // reject an expired token before the function gets a chance to attach
        // CORS headers. The callback validates this token inside the function.
        body: JSON.stringify({ code, user_id: userId, bank_name: resolvedBankName, access_token: accessToken }),
      });

      const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      console.log('[BankCallback] response:', res.status, json);

      if (!res.ok) {
        setStatus('error');
        setMessage(json?.error || `HTTP ${res.status}`);
        console.error('[BankCallback] error response:', json);
        return;
      }

      setImported(json.imported || 0);
      setStatus('success');
      const detail = json.total != null ? ` (найдено в банке: ${json.total})` : '';
      setMessage(`Импортировано транзакций: ${json.imported || 0}${detail}`);
      if (json.debug) console.log('[BankCallback] debug:', json.debug);
      if (json.debug?.upsert_error) console.error('[BankCallback] upsert_error:', json.debug.upsert_error);
      if (json.insert_error) console.error('[BankCallback] insert_error:', json.insert_error);
      toast({ title: `${resolvedBankName || 'Банк'} подключён`, description: `Импортировано ${json.imported || 0} транзакций${detail}` });
    } catch (e) {
      setStatus('error');
      setMessage(String(e));
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="max-w-md w-full mx-auto p-8 bg-card border border-border rounded-2xl shadow-lg text-center space-y-6">
        <div className="flex justify-center">
          {status === 'loading' && <Loader2 className="h-12 w-12 text-primary animate-spin" />}
          {status === 'success' && <CheckCircle2 className="h-12 w-12 text-green-500" />}
          {status === 'error'   && <AlertCircle  className="h-12 w-12 text-destructive" />}
        </div>
        <div>
          <h1 className="text-xl font-bold mb-2">
            {status === 'loading' ? `Подключение ${bankName}...` :
             status === 'success' ? `${bankName} подключён!` :
             'Ошибка подключения'}
          </h1>
          <p className="text-muted-foreground text-sm">{message}</p>
        </div>
        {status !== 'loading' && (
          <Button onClick={() => navigate('/')} className="w-full">
            Перейти в приложение
          </Button>
        )}
      </div>
    </div>
  );
}
