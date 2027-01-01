import { useState, useEffect } from 'react';
import { ArrowRightLeft, Loader2 } from 'lucide-react';
import { format } from 'date-fns';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

type Language = 'pl' | 'ru' | 'en' | 'uk';

const translations: Record<Language, Record<string, string>> = {
  pl: {
    title: 'Konwertuj walutę',
    from: 'Z waluty',
    to: 'Na walutę',
    amount: 'Kwota',
    result: 'Wynik',
    apply: 'Zastosuj',
    cancel: 'Anuluj',
    loading: 'Ładowanie kursów...',
    error: 'Błąd ładowania kursów',
    rate: 'Kurs',
    actualDate: 'Kurs z dnia',
    nearestDate: 'Najbliższy dostępny kurs z dnia',
  },
  ru: {
    title: 'Конвертировать валюту',
    from: 'Из валюты',
    to: 'В валюту',
    amount: 'Сумма',
    result: 'Результат',
    apply: 'Применить',
    cancel: 'Отмена',
    loading: 'Загрузка курсов...',
    error: 'Ошибка загрузки курсов',
    rate: 'Курс',
    actualDate: 'Курс на дату',
    nearestDate: 'Ближайший доступный курс на дату',
  },
  en: {
    title: 'Convert currency',
    from: 'From currency',
    to: 'To currency',
    amount: 'Amount',
    result: 'Result',
    apply: 'Apply',
    cancel: 'Cancel',
    loading: 'Loading rates...',
    error: 'Failed to load rates',
    rate: 'Rate',
    actualDate: 'Rate date',
    nearestDate: 'Nearest available rate date',
  },
  uk: {
    title: 'Конвертувати валюту',
    from: 'З валюти',
    to: 'У валюту',
    amount: 'Сума',
    result: 'Результат',
    apply: 'Застосувати',
    cancel: 'Скасувати',
    loading: 'Завантаження курсів...',
    error: 'Помилка завантаження курсів',
    rate: 'Курс',
    actualDate: 'Курс на дату',
    nearestDate: 'Найближчий доступний курс на дату',
  },
};

const currencies = [
  { value: 'PLN', label: 'zł', name: 'Złoty' },
  { value: 'EUR', label: '€', name: 'Euro' },
  { value: 'USD', label: '$', name: 'Dollar' },
  { value: 'UAH', label: '₴', name: 'Hryvnia' },
  { value: 'RUB', label: '₽', name: 'Ruble' },
  { value: 'BYN', label: 'Br', name: 'BYN' },
];

const CACHE_KEY = 'currency_rates_by_date_v1:';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

async function fetchLiveRates(date: string): Promise<Record<string, number>> {
  try {
    const cached = localStorage.getItem(CACHE_KEY + date);
    if (cached) {
      const { ts, rates } = JSON.parse(cached) as { ts: number; rates: Record<string, number> };
      if (Date.now() - ts < CACHE_TTL_MS) return rates;
    }
  } catch {
    /* ignore parse errors */
  }

  // Free CDN API — no key required, updated daily
  const url = `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/usd.json`;
  const resp = await fetch(url);
  if (resp.status === 404) throw new RangeError('Rates unavailable for date');
  if (!resp.ok) throw new Error('Network response not ok');
  const json = await resp.json() as { date?: string; usd?: Record<string, number> };
  if (json.date !== date || !json.usd) throw new Error('Rates unavailable for selected date');

  const needed = ['eur', 'pln', 'uah', 'rub', 'byn'];
  const rates: Record<string, number> = { USD: 1 };
  for (const code of needed) {
    if (json.usd[code]) rates[code.toUpperCase()] = json.usd[code];
  }

  try {
    localStorage.setItem(CACHE_KEY + date, JSON.stringify({ ts: Date.now(), rates }));
  } catch {
    /* ignore storage errors */
  }

  return rates;
}

const fetchNearestRates = async (date: string): Promise<{ date: string; rates: Record<string, number> }> => {
  const day = new Date(`${date}T00:00:00Z`);
  // Never substitute a later day's rate. Public holidays can span several days.
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(day.getTime() - offset * 86400000).toISOString().slice(0, 10);
    try {
      return { date: candidate, rates: await fetchLiveRates(candidate) };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  throw new Error('No rates found in the preceding seven days');
};

interface CurrencyConverterProps {
  isOpen: boolean;
  onClose: () => void;
  onApply: (amount: string, currency: string, fromAmount: string, fromCurrency: string, rate: string) => void;
  currentAmount: string;
  currentCurrency: string;
  language: Language | string;
  date: Date;
}

export const CurrencyConverter = ({
  isOpen,
  onClose,
  onApply,
  currentAmount,
  currentCurrency,
  language,
  date,
}: CurrencyConverterProps) => {
  const lang = (language in translations ? language : 'en') as Language;
  const t = translations[lang];
  
  const [fromCurrency, setFromCurrency] = useState(currentCurrency !== 'PLN' ? currentCurrency : 'EUR');
  const [toCurrency, setToCurrency] = useState(currentCurrency);
  const [amount, setAmount] = useState(currentAmount || '');
  const [result, setResult] = useState('');
  const [loading, setLoading] = useState(false);
  const [ratesError, setRatesError] = useState(false);
  const [rates, setRates] = useState<Record<string, number>>({});
  const [actualRateDate, setActualRateDate] = useState('');
  const rateDate = format(date, 'yyyy-MM-dd');

  // Initialize with opposite currencies + fetch live rates
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setToCurrency(currentCurrency);
    setFromCurrency(currentCurrency === 'PLN' ? 'EUR' : (currentCurrency === 'EUR' ? 'USD' : 'EUR'));
    setAmount('');
    setResult('');
    setRatesError(false);
    setRates({});
    setActualRateDate('');
    setLoading(true);
    fetchNearestRates(rateDate)
      .then((response) => {
        if (active) { setRates(response.rates); setActualRateDate(response.date); }
      })
      .catch(() => {
        if (active) setRatesError(true);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [isOpen, currentCurrency, rateDate]);

  // Calculate result when inputs change
  useEffect(() => {
    if (amount && rates[fromCurrency] > 0 && rates[toCurrency] > 0 && !isNaN(parseFloat(amount))) {
      const fromRate = rates[fromCurrency];
      const toRate = rates[toCurrency];
      // Convert to USD first, then to target currency
      const usdAmount = parseFloat(amount) / fromRate;
      const convertedAmount = usdAmount * toRate;
      setResult(convertedAmount.toFixed(2));
    } else {
      setResult('');
    }
  }, [amount, fromCurrency, toCurrency, rates]);

  const handleSwapCurrencies = () => {
    const temp = fromCurrency;
    setFromCurrency(toCurrency);
    setToCurrency(temp);
  };

  const handleApply = () => {
    if (result) {
      onApply(result, toCurrency, amount, fromCurrency, getExchangeRate());
      onClose();
    }
  };

  const getExchangeRate = () => {
    const fromRate = rates[fromCurrency];
    const toRate = rates[toCurrency];
    return (toRate / fromRate).toFixed(4);
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ArrowRightLeft className="w-5 h-5" />
            {t.title}
          </DialogTitle>
        </DialogHeader>
        
        <div className="space-y-4 py-4">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="w-6 h-6 animate-spin mr-2" />
              <span>{t.loading}</span>
            </div>
          ) : (
            <>
              {/* From Currency & Amount */}
              <div className="space-y-2">
                <Label>{t.from}</Label>
                <div className="flex gap-2">
                  <Select value={fromCurrency} onValueChange={setFromCurrency}>
                    <SelectTrigger className="w-24">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {currencies.map(c => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label} {c.value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="flex-1"
                  />
                </div>
              </div>

              {/* Swap Button */}
              <div className="flex justify-center">
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={handleSwapCurrencies}
                  className="rounded-full"
                >
                  <ArrowRightLeft className="w-4 h-4" />
                </Button>
              </div>

              {/* To Currency & Result */}
              <div className="space-y-2">
                <Label>{t.to}</Label>
                <div className="flex gap-2">
                  <Select value={toCurrency} onValueChange={setToCurrency}>
                    <SelectTrigger className="w-24">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {currencies.map(c => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label} {c.value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    type="text"
                    value={result}
                    readOnly
                    className="flex-1 bg-muted font-semibold"
                    placeholder="0.00"
                  />
                </div>
              </div>

              {ratesError && <p className="text-sm text-destructive">{t.error} ({rateDate}).</p>}
              {!ratesError && Object.keys(rates).length > 0 && (!rates[fromCurrency] || !rates[toCurrency]) && <p className="text-sm text-destructive">{t.error} ({fromCurrency} / {toCurrency}, {rateDate}).</p>}
              {actualRateDate && <p className="text-xs text-muted-foreground text-center">{actualRateDate === rateDate ? t.actualDate : t.nearestDate}: {actualRateDate} · cdn.jsdelivr.net</p>}
              {/* Exchange Rate Display */}
              {amount && result && (
                <div className="text-sm text-muted-foreground text-center py-2 border-t space-y-0.5">
                  <div>{t.rate}: 1 {fromCurrency} = {getExchangeRate()} {toCurrency}</div>
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex gap-2 pt-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={onClose}
                  className="flex-1"
                >
                  {t.cancel}
                </Button>
                <Button
                  type="button"
                  onClick={handleApply}
                  disabled={!result || ratesError || loading}
                  className="flex-1"
                >
                  {t.apply}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
