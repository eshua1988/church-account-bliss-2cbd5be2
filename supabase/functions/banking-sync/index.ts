const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-user-token, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function b64urlEncode(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}
function base64url(buf) {
  const bytes = new Uint8Array(buf); let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}
function normalizePem(raw) {
  let pem = raw.replace(/\\n/g,'\n')
  if (!pem.includes('-----BEGIN')) pem = '-----BEGIN PRIVATE KEY-----\n'+pem+'\n-----END PRIVATE KEY-----'
  return pem.trim()
}
async function createJWT(privateKeyPem, appId) {
  const body = normalizePem(privateKeyPem).replace(/-----BEGIN [A-Z ]+-----/g,'').replace(/-----END [A-Z ]+-----/g,'').replace(/\s+/g,'')
  const der = Uint8Array.from(atob(body), c => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, { name:'RSASSA-PKCS1-v1_5', hash:'SHA-256' }, false, ['sign'])
  const now = Math.floor(Date.now()/1000)
  const h = b64urlEncode(JSON.stringify({typ:'JWT',alg:'RS256',kid:appId}))
  const p = b64urlEncode(JSON.stringify({iss:'enablebanking.com',aud:'api.enablebanking.com',iat:now,exp:now+3600}))
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(h+'.'+p))
  return h+'.'+p+'.'+base64url(sig)
}

const respond = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
})

// A short lookback can permanently miss older operations when a sync was not
// run for several weeks. Keep a full year available for reconciliation.
const SYNC_LOOKBACK_DAYS = 365
const transactionKey = (transaction) => `${transaction.date}|${transaction.amount}|${transaction.type}|${transaction.currency}|${transaction.bank_title || transaction.description}`
const bankCreatedAt = (transaction) => {
  const exact = Date.parse(transaction.bank_sort_time || '')
  if (Number.isFinite(exact)) return new Date(exact).toISOString()
  const base = Date.parse(`${transaction.date}T23:59:59.000Z`)
  return new Date((Number.isFinite(base) ? base : Date.now()) - (transaction.bank_order || 0) * 1000).toISOString()
}

const bankDateParts = (tx, fallback) => {
  const rawDate = tx.booking_date || tx.value_date || fallback
  const rawTime = tx.booking_date_time || tx.booking_datetime || tx.transaction_date_time || tx.transaction_datetime
  const exact = rawTime || (rawDate && String(rawDate).includes('T') ? rawDate : '')
  const date = String(rawDate || fallback).slice(0, 10)
  return { date, exact: exact ? String(exact) : null }
}

const normalizeYears = (years) => [...new Set((Array.isArray(years) ? years : []).map(Number))]
  .filter(year => Number.isInteger(year) && year >= 1900 && year <= 2100)

const applyYearFilter = (query, years) => {
  if (!years.length) return query
  const ranges = years.map(year => `and(date.gte.${year}-01-01,date.lt.${year + 1}-01-01)`).join(',')
  return query.or(ranges)
}

const loadDashboardSnapshot = async (db, userId, offset = 0, allTransactions = false, years = []) => {
  const start = Math.max(0, Number(offset) || 0)
  const normalizedYears = normalizeYears(years)
  let transactionsQuery = applyYearFilter(db.from('transactions')
    .select('*')
    .eq('user_id', userId)
    .order('date', { ascending: false })
    .order('created_at', { ascending: false }), normalizedYears)
  if (!allTransactions) transactionsQuery = transactionsQuery.range(start, start + 99)

  // Account balances are cumulative. Year selection filters the table only;
  // the balance card must always use the complete account history.
  const totalsQuery = db.from('transaction_currency_summaries')
    .select('currency, income, expense, transaction_count')
    .eq('user_id', userId)

  const [transactionsResult, totalsResult, categoriesResult] = await Promise.all([
    transactionsQuery,
    totalsQuery,
    db.from('categories')
      .select('id, user_id, name, type, sort_order, created_at, planning_year, planned_amount')
      .eq('user_id', userId)
      .order('sort_order', { ascending: true }),
  ])
  if (transactionsResult.error) throw transactionsResult.error
  if (totalsResult.error) throw totalsResult.error
  if (categoriesResult.error) throw categoriesResult.error

  const currencyTotals = totalsResult.data || []

  return {
    transactions: transactionsResult.data || [],
    currency_totals: currencyTotals.map(row => ({
      currency: row.currency,
      income: Number(row.income) || 0,
      expense: Number(row.expense) || 0,
      balance: (Number(row.income) || 0) - (Number(row.expense) || 0),
      transaction_count: Number(row.transaction_count) || 0,
    })),
    categories: categoriesResult.data || [],
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return respond(405, { error: 'Метод не поддерживается' })
  try {
    const { user_id, bank_name, access_token, action, offset, all_transactions, years } = await req.json()
    if (!user_id) return respond(400, { error: 'user_id обязателен' })

    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

    if (!supabaseUrl || !supabaseKey) return respond(500, { error: 'SUPABASE_URL / SERVICE_ROLE_KEY не настроены' })

    const authorization = req.headers.get('authorization') || ''
    const authorizationToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1]
    // Browser requests deliberately do not use Authorization: Supabase's
    // gateway can reject a stale browser JWT before the function can add CORS
    // headers. The token is still validated below from the HTTPS request body.
    // Keep the custom-header fallback briefly for an already-cached app build.
    const token = access_token || req.headers.get('x-user-token') || authorizationToken
    if (!token) return respond(401, { error: 'Требуется авторизация' })

    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2')

    // Gateway JWT verification is disabled so that browsers can receive this
    // function's CORS response. Validate every request here before using the
    // service-role client below. The service-role token is intentionally
    // allowed for the server-to-server sync from public-transactions.
    if (authorizationToken !== supabaseKey) {
      const auth = createClient(supabaseUrl, supabaseKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      })
      const { data: { user }, error: authError } = await auth.auth.getUser(token)
      if (authError || !user) return respond(401, { error: 'Недействительная авторизация' })
      if (user.id !== user_id) return respond(403, { error: 'Нельзя синхронизировать банковские данные другого пользователя' })
    }

    const db = createClient(supabaseUrl, supabaseKey)

    // The dashboard deliberately uses this endpoint too. Some installed
    // browsers keep a healthy connection to banking-sync but stall direct
    // PostgREST calls; this path is authenticated in exactly the same way and
    // reads only the caller's own data.
    if (action === 'dashboard') {
      return respond(200, await loadDashboardSnapshot(db, user_id, offset, Boolean(all_transactions), years))
    }

    const privateKey = Deno.env.get('EB_PRIVATE_KEY')
    const appId = Deno.env.get('EB_APP_ID')
    if (!appId || !privateKey) return respond(400, { error: 'Секреты EB_APP_ID / EB_PRIVATE_KEY не настроены' })

    // Load saved connections — single bank or all
    let query = db.from('bank_connections')
      .select('session_id, accounts, last_sync_at, bank_name')
      .eq('user_id', user_id)
    if (bank_name) query = query.eq('bank_name', bank_name)

    const { data: connections, error: connErr } = await query

    if (connErr || !connections || connections.length === 0) {
      return respond(404, { error: bank_name ? `Банк ${bank_name} не подключён.` : 'Нет подключённых банков.' })
    }

    const jwt = await createJWT(privateKey, appId)
    const ebHeaders = { 'Authorization': 'Bearer '+jwt, 'Content-Type': 'application/json' }

    let totalImported = 0
    let totalTx = 0
    let totalExisting = 0
    let totalMissing = 0
    let totalExtra = 0
    let totalRemovedExtra = 0
    const missingTransactions = []
    const extraTransactions = []
    const allSyncDebug = []
    const closedSessionBanks = new Set()

    for (const conn of connections) {
      const connBankName = conn.bank_name || 'PKO BP'
      const source = connBankName.toLowerCase().replace(/\s+/g, '_')
      let accounts = conn.accounts || []

      // If no accounts saved, try refreshing from the session
      if (accounts.length === 0 && conn.session_id) {
        try {
          const sessRes = await fetch(`https://api.enablebanking.com/sessions/${conn.session_id}`, {
            headers: ebHeaders,
          })
          if (sessRes.ok) {
            const sessData = await sessRes.json()
            accounts = sessData.accounts || []
            // Save refreshed accounts back to DB
            if (accounts.length > 0) {
              const accountsInfo = accounts.map(a => ({
                uid: a.uid,
                iban: a.account_id?.iban || a.iban || '',
                name: a.account_id?.iban || a.uid,
              }))
              await db.from('bank_connections').update({ accounts: accountsInfo })
                .eq('user_id', user_id).eq('bank_name', connBankName)
            }
          } else if (sessRes.status === 401) {
            const sessionError = await sessRes.text()
            if (/CLOSED_SESSION|session is closed/i.test(sessionError)) {
              closedSessionBanks.add(connBankName)
            }
          }
        } catch (e) {
          // ignore session refresh error
        }
      }

      if (accounts.length === 0) {
        allSyncDebug.push({ bank: connBankName, error: 'Нет счетов. Попробуйте переподключить банк.' })
        continue
      }

    // Always reconcile a full year. Do not anchor the search to last_sync_at:
    // a previous empty/partial response must not hide later bank operations.
    const today = new Date()
    const dateTo = today.toISOString().split('T')[0]
    const dateFromValue = new Date(today)
    dateFromValue.setDate(dateFromValue.getDate() - SYNC_LOOKBACK_DAYS)
    const dateFrom = dateFromValue.toISOString().split('T')[0]

    const allTx = []
    const syncDebug = []
    let accountFetchSuccesses = 0
    let missingForBank = []
    let extraForBank = []

    for (const acc of accounts) {
      const uid = acc.uid
      if (!uid) continue
      let pageCount = 0
      let continuationKey = null
      let totalForAcc = 0

      // The application imports completed bank operations only.
      for (const transactionStatus of ['BOOK']) {
        continuationKey = null
        do {
        const url = new URL(`https://api.enablebanking.com/accounts/${uid}/transactions`)
        url.searchParams.set('date_from', dateFrom)
        url.searchParams.set('transaction_status', transactionStatus)
        url.searchParams.set('strategy', 'longest')
        if (continuationKey) url.searchParams.set('continuation_key', continuationKey)

        const txRes = await fetch(url.toString(), { headers: ebHeaders })
        const txText = await txRes.text()
        let txData = {}
        try { txData = JSON.parse(txText) } catch {}

        if (!txRes.ok) {
          if (txRes.status === 401 && /CLOSED_SESSION|session is closed/i.test(txText)) {
            closedSessionBanks.add(connBankName)
          }
          syncDebug.push({ uid, page: pageCount, status: txRes.status, error: txText.slice(0,200) })
          break
        }

        accountFetchSuccesses++

        const pageTxs = txData.transactions || []
        totalForAcc += pageTxs.length

        for (const tx of pageTxs) {
          const amount = parseFloat(tx.transaction_amount?.amount || tx.amount || '0')
          const debit = tx.credit_debit_indicator === 'DBIT' || amount < 0
          const rawBankTitle = Array.isArray(tx.remittance_information)
            ? tx.remittance_information.join(' ')
            : (tx.remittance_information || '')
          const bankTitle = String(rawBankTitle)
            .replace(/(?:\d{4}\s*)?OD:\s*\d+\s+DO:\s*\d+\s+MOBILE-PAYMENT-C2C\b/gi, ' ')
            .replace(/OD:\s*[\d*]+\s+DO:\s*[\d*]+(?=\s|$|[.,;])/gi, ' ')
            .replace(/\bPRZELEW\s+NA\s+TELEFON\s+[\d*]+\.?/gi, ' ')
            .replace(/\b\d{4}\s+\d{10,}\s+MOBILE-PAYMENT-ATM-TX-CODE\b/gi, ' ')
            .replace(/(^|\s)(?:TRANSFER[-_\s]?(?:IN|OUT)|MOBILE-PAYMENT-C2C-EXTERNAL)(?=\s|$)/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim()
          const bankSender = tx.debtor?.name || ''
          const bankRecipient = tx.creditor?.name || ''
          const bankDate = bankDateParts(tx, dateFrom)
          allTx.push({
            date: bankDate.date,
            bank_sort_time: bankDate.exact,
            amount: Math.abs(amount),
            currency: String(tx.transaction_amount?.currency || tx.currency || 'PLN').toUpperCase(),
            description: bankTitle || bankSender || bankRecipient || connBankName,
            type: debit ? 'expense' : 'income',
            external_id: tx.entry_reference || tx.transaction_id || null,
            bank_title: bankTitle || null,
            bank_sender: bankSender || null,
            bank_recipient: bankRecipient || null,
          })
        }

        continuationKey = txData.continuation_key || null
        pageCount++
        if (pageCount >= 50) break
        } while (continuationKey)
      }

      syncDebug.push({ uid, pages: pageCount, total: totalForAcc })
    }

    // Insert new transactions (skip duplicates)
    let imported = 0
    let insertError = null

    if (allTx.length > 0) {
      const uniqueBankTransactions = new Map()
      allTx.forEach(transaction => {
        const key = transaction.external_id || transactionKey(transaction)
        if (!uniqueBankTransactions.has(key)) uniqueBankTransactions.set(key, transaction)
      })
      allTx.splice(0, allTx.length, ...uniqueBankTransactions.values())
      // Use the bank's exact booking timestamp for the hidden sort order.
      allTx.sort((a, b) => {
        const aTime = Date.parse(a.bank_sort_time || `${a.date}T00:00:00Z`)
        const bTime = Date.parse(b.bank_sort_time || `${b.date}T00:00:00Z`)
        return bTime - aTime
      })
      const dayOrders = new Map()
      allTx.forEach(transaction => {
        if (!transaction.bank_sort_time) {
          const order = dayOrders.get(transaction.date) || 0
          transaction.bank_order = order
          dayOrders.set(transaction.date, order + 1)
        }
      })
      // Deduplicate by external_id
      const { data: existing } = await db.from('transactions')
        .select('id, external_id, date, amount, description, bank_title, bank_sender, bank_recipient, type, currency')
        .eq('user_id', user_id)
        .eq('source', source)
        .gte('date', dateFrom)
      const { data: existingWithExternalIds } = await db.from('transactions')
        .select('external_id')
        .eq('user_id', user_id)
        .not('external_id', 'is', null)
      const existingIds = new Set((existingWithExternalIds || []).map(r => r.external_id))
      totalExisting += (existing || []).length
      const matchedExisting = new Set()
      const matchedBankRows = []
      const existingKeys = new Map()
      ;(existing || []).forEach((row, index) => {
        const key = transactionKey(row)
        const indexes = existingKeys.get(key) || []
        indexes.push(index)
        existingKeys.set(key, indexes)
      })

      missingForBank = allTx.filter(t => {
        const externalIndex = t.external_id
          ? (existing || []).findIndex((row, index) => row.external_id === t.external_id && !matchedExisting.has(index))
          : -1
        if (externalIndex >= 0) {
          matchedExisting.add(externalIndex)
          matchedBankRows.push({ row: existing[externalIndex], transaction: t })
          return false
        }
        const indexes = existingKeys.get(transactionKey(t)) || []
        const matchIndex = indexes.find(index => !matchedExisting.has(index))
        if (matchIndex === undefined) return true
        matchedExisting.add(matchIndex)
        matchedBankRows.push({ row: existing[matchIndex], transaction: t })
        return false
      })
      // Existing imports already received their bank timestamp on their first
      // import. Updating every matched row created hundreds of simultaneous
      // PostgREST requests and could exhaust the Edge Function worker (HTTP 546).
      totalMissing += missingForBank.length
      missingForBank.slice(0, 100).forEach(t => missingTransactions.push({
        bank: connBankName,
        date: t.date,
        amount: t.amount,
        type: t.type,
        description: t.description,
      }))
      extraForBank = (existing || []).filter((_, index) => !matchedExisting.has(index))
      totalExtra += extraForBank.length
      extraForBank.slice(0, 100).forEach(t => extraTransactions.push({
        bank: connBankName,
        date: t.date,
        amount: t.amount,
        type: t.type,
        description: t.bank_title || t.description,
      }))

      // Rows in `existing` are exclusively previous imports from this bank
      // (the query is scoped by user and source). If the bank's current BOOK
      // history no longer contains one of them, it is stale bank data, not a
      // manual application transaction. Remove it so the application balance
      // remains equal to the balance shown by the bank.
      const staleIds = extraForBank.map(t => t.id).filter(Boolean)
      if (staleIds.length > 0) {
        const { error: staleDeleteError } = await db.from('transactions')
          .delete()
          .eq('user_id', user_id)
          .eq('source', source)
          .in('id', staleIds)
        if (staleDeleteError) {
          insertError = String(staleDeleteError.message)
        } else {
          totalRemovedExtra += staleIds.length
        }
      }

      // The reconciliation result is the authoritative import list. This
      // prevents a second deduplication pass from dropping the missing row.
      const seenExternalIds = new Set()
      const seenKeys = new Set()
      const newTx = missingForBank.filter(t => {
        if (t.external_id) {
          if (seenExternalIds.has(t.external_id)) return false
          seenExternalIds.add(t.external_id)
        }
        const key = transactionKey(t)
        if (seenKeys.has(key)) return false
        seenKeys.add(key)
        return true
      })

      if (newTx.length > 0) {
        // Find default income category
        const { data: incomeCats } = await db.from('categories')
          .select('id')
          .eq('user_id', user_id)
          .eq('type', 'income')
          .order('sort_order', { ascending: true })
          .limit(1)
        const defaultIncomeCatId = incomeCats?.[0]?.id || null

        // Detect "Целевые пожертвования" — income with a 2-digit number in bank_title
        // Patterns: "37 oleksandr", "37oleksandr", "PRZELEW NA TELEFON 48666***427. 37oleksandr"
        const targetedDonationRegex = /(?:^|\.\s*)\d{2}(?:\s|\D)/i

        const { data: rules } = await db.from('department_rules').select('*').eq('user_id', user_id)
        const insertedRows = newTx.map(t => {
          const isTargetedDonation = t.type === 'income' && t.bank_title && targetedDonationRegex.test(t.bank_title)
          const title = (t.bank_title || '').toLowerCase()
          const description = (t.description || '').toLowerCase()
          const matchingRule = (rules || []).find(rule => {
            if (rule.transaction_type && rule.transaction_type !== t.type) return false
            const searchTerms = String(rule.search_text || '')
              .split(',')
              .map(term => term.trim().toLowerCase())
              .filter(Boolean)
            return searchTerms.some(term => title.includes(term) || description.includes(term))
          })
          return {
            user_id,
            date: t.date,
            created_at: bankCreatedAt(t),
            amount: t.amount,
            currency: t.currency,
            description: t.description,
            type: t.type,
            category_id: t.type === 'income' ? defaultIncomeCatId : null,
            source,
            external_id: t.external_id || null,
            bank_title: t.bank_title || null,
            bank_sender: t.bank_sender || null,
            bank_recipient: t.bank_recipient || null,
            department_name: isTargetedDonation ? 'Целевые пожертвования' : (matchingRule?.department_name || null),
          }
        })

        // A bank statement may contain hundreds of operations. Send small
        // batches instead of one request per row so the function stays below
        // the Edge worker CPU/memory limits.
        const batchSize = 100
        for (let start = 0; start < insertedRows.length; start += batchSize) {
          const batch = insertedRows.slice(start, start + batchSize)
          const { error } = await db.from('transactions').insert(batch)
          if (!error) {
            imported += batch.length
            continue
          }

          // A global external_id from an old import can make a valid batch
          // conflict. Retry only that exceptional batch one row at a time.
          for (const row of batch) {
            let { error: rowError } = await db.from('transactions').insert(row)
            if (rowError?.code === '23505' && row.external_id) {
              const retry = await db.from('transactions').insert({ ...row, external_id: null })
              rowError = retry.error
            }
            if (rowError) {
              insertError = String(rowError.message)
            } else {
              imported++
            }
          }
        }
      }
    }

    if (accountFetchSuccesses > 0) {
      await db.from('bank_connections').update({
        last_sync_at: new Date().toISOString()
      }).eq('user_id', user_id).eq('bank_name', connBankName)
    }

    totalImported += imported
    totalTx += allTx.length
    allSyncDebug.push({
      bank: connBankName,
      imported,
      total: allTx.length,
      missing: missingForBank.length,
      extra: extraForBank.length,
      date_from: dateFrom,
      date_to: dateTo,
      insert_error: insertError,
      fetch_successes: accountFetchSuccesses,
      debug: syncDebug,
    })
    } // end for each connection

    // Return a fresh dashboard page in this same response. This prevents the
    // PWA from making a second data request after a lengthy bank import.
    let dashboard = null
    try {
      dashboard = await loadDashboardSnapshot(db, user_id)
    } catch (snapshotError) {
      console.error('Unable to attach dashboard snapshot:', snapshotError)
    }

    return respond(200, {
      imported: totalImported,
      total: totalTx,
      bank_total: totalTx,
      app_total: totalExisting,
      missing: Math.max(totalMissing - totalImported, 0),
      extra: Math.max(totalExtra - totalRemovedExtra, 0),
      removed_extra: totalRemovedExtra,
      missing_transactions: totalImported > 0 ? [] : missingTransactions,
      extra_transactions: totalRemovedExtra > 0 ? [] : extraTransactions,
      reauthorization_required: [...closedSessionBanks],
      errors: [
        ...allSyncDebug.filter(d => d.insert_error).map(d => d.insert_error),
        ...[...closedSessionBanks].map(bank => `Сессия банка ${bank} завершена. Нажмите «Переподключить банк» и подтвердите вход в банке.`),
      ],
      date_from: connections.map(c => c.last_sync_at ? new Date(c.last_sync_at).toISOString().split('T')[0] : '2020-01-01').join(', '),
      banks: connections.map(c => c.bank_name),
      debug: allSyncDebug,
      dashboard,
    })
  } catch(e) {
    return respond(500, { error: String(e) })
  }
})
