const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { query, dbData, loadDb } = require('../db');

/**
 * Dynamically read WatchPay configuration from database settings.
 * Never caches or hardcodes API secrets.
 */
async function getWatchPayConfig() {
  loadDb();
  let settings = dbData.settings || {};
  try {
    const row = await query.get('SELECT * FROM settings LIMIT 1');
    if (row) settings = { ...settings, ...row };
  } catch (e) {
    // Fallback to in-memory settings
  }

  const rawBaseUrl = String(settings.watchpay_base_url || 'https://watchpay.cc').trim().replace(/\/+$/, '');
  return {
    enabled: Boolean(settings.watchpay_enabled),
    payoutEnabled: Boolean(settings.watchpay_payout_enabled),
    baseUrl: rawBaseUrl || 'https://watchpay.cc',
    apiKey: String(settings.watchpay_api_key || '').trim(),
    apiSecret: String(settings.watchpay_api_secret || '').trim()
  };
}

/**
 * Exact WatchPay SHA256 signature algorithm:
 * 1. Remove `sign`
 * 2. Exclude null, undefined, "", "none", "null" (case-insensitive after trim)
 * 3. Convert booleans to "true" / "false"
 * 4. Sort keys alphabetically (ASCII ascending)
 * 5. Join raw key=value pairs with &
 * 6. Append &key=<watchpay_api_secret>
 * 7. SHA256 lowercase hex
 */
function generateSignature(payload, apiSecret) {
  const valid = {};
  for (const [k, v] of Object.entries(payload || {})) {
    if (k === 'sign') continue;
    if (v === null || v === undefined) continue;

    let vStr;
    if (typeof v === 'boolean') {
      vStr = v ? 'true' : 'false';
    } else {
      vStr = String(v).trim();
      const lower = vStr.toLowerCase();
      if (vStr === '' || lower === 'none' || lower === 'null') continue;
    }
    valid[k] = vStr;
  }

  const sortedKeys = Object.keys(valid).sort();
  const joined = sortedKeys.map((k) => `${k}=${valid[k]}`).join('&');
  const stringToSign = `${joined}&key=${apiSecret}`;
  return crypto.createHash('sha256').update(stringToSign, 'utf8').digest('hex').toLowerCase();
}

/**
 * Constant-time SHA256 signature verification for WatchPay webhooks.
 */
function verifySignature(payload, apiSecret) {
  if (!payload || !payload.sign || !apiSecret) return false;
  const provided = String(payload.sign).trim().toLowerCase();
  const expected = generateSignature(payload, apiSecret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Internal HTTP/HTTPS JSON POST helper with timeout.
 */
function postJson(fullUrl, bodyObj, headers = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(fullUrl);
    } catch (err) {
      return reject(new Error(`Invalid WatchPay URL: ${fullUrl}`));
    }

    const dataString = JSON.stringify(bodyObj);
    const lib = parsedUrl.protocol === 'http:' ? http : https;
    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(dataString),
        ...headers
      }
    };

    const req = lib.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch (e) {
          return reject(new Error(`WatchPay returned non-JSON (${res.statusCode}): ${body.slice(0, 300)}`));
        }
        if (res.statusCode >= 400) {
          const msg = parsed.error || parsed.message || parsed.msg || `WatchPay HTTP ${res.statusCode}`;
          const err = new Error(msg);
          err.statusCode = res.statusCode;
          err.response = parsed;
          return reject(err);
        }
        resolve(parsed);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('WatchPay API request timed out'));
    });
    req.on('error', (err) => reject(err));
    req.write(dataString);
    req.end();
  });
}

/**
 * Best-effort extraction of UPI ID / upi:// link from a WatchPay checkout page
 * so our custom in-app payment UI can render QR & Paytm/PhonePe deep links directly.
 */
function tryExtractUpiFromPayUrl(payUrl, timeoutMs = 3500) {
  return new Promise((resolve) => {
    if (!payUrl) return resolve(null);
    let parsedUrl;
    try {
      parsedUrl = new URL(payUrl);
    } catch {
      return resolve(null);
    }
    const lib = parsedUrl.protocol === 'http:' ? http : https;
    const req = lib.get(payUrl, { timeout: timeoutMs }, (res) => {
      let html = '';
      res.on('data', (c) => {
        if (html.length < 150000) html += c;
      });
      res.on('end', () => {
        const upiLinkMatch = html.match(/upi:\/\/pay\?[^"'\\s<>]+/i);
        const upiIdMatch = html.match(/[a-zA-Z0-9._-]{3,64}@(?:ybl|ibl|axl|oksbi|okaxis|okicici|okhdfcbank|paytm|ptyes|upi|apl|sbi|hdfcbank|icici|kotak|indus|federal|barodampay|fbl)/i);
        resolve({
          upi_intent: upiLinkMatch ? upiLinkMatch[0] : null,
          upi_id: upiIdMatch ? upiIdMatch[0] : null
        });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

async function callWatchPay(endpoint, payload, timeoutMs = 15000) {
  const cfg = await getWatchPayConfig();
  if (!cfg.apiKey || !cfg.apiSecret) {
    throw new Error('WatchPay API Key and Secret are not configured in Admin Settings.');
  }

  const signedPayload = { ...payload };
  signedPayload.sign = generateSignature(signedPayload, cfg.apiSecret);

  return postJson(`${cfg.baseUrl}${endpoint}`, signedPayload, {
    'X-Api-Key': cfg.apiKey,
    'X-Api-Secret': cfg.apiSecret
  }, timeoutMs);
}

/**
 * 1. Create Deposit (Pay-in): POST {base_url}/api/v1/pay/create
 */
async function createDeposit({ merchant_order_id, amount, user_name, notify_url, redirect_url, ext }) {
  const payload = {
    merchant_order_id: String(merchant_order_id),
    amount: Number(amount).toFixed(2),
    user_name: String(user_name || 'Customer'),
    notify_url,
    redirect_url,
    currency: 'INR',
    ext: ext ? String(ext) : String(merchant_order_id)
  };
  return callWatchPay('/api/v1/pay/create', payload);
}

/**
 * 2. Query Deposit Status: POST {base_url}/api/v1/pay/query
 */
async function queryDeposit(merchant_order_id, timeoutMs = 5000) {
  return callWatchPay('/api/v1/pay/query', {
    merchant_order_id: String(merchant_order_id)
  }, timeoutMs);
}

/**
 * 3. Bind / Submit UTR: POST {base_url}/api/v1/pay/bind-utr
 */
async function bindUtr(merchant_order_id, utr) {
  return callWatchPay('/api/v1/pay/bind-utr', {
    merchant_order_id: String(merchant_order_id),
    utr: String(utr).trim()
  });
}

/**
 * 4. Create Withdrawal (Pay-out): POST {base_url}/api/v1/payout/create
 */
async function createPayout({ merchant_order_id, amount, account_name, account_number, ifsc_code, notify_url, ext }) {
  const payload = {
    merchant_order_id: String(merchant_order_id),
    amount: Number(amount).toFixed(2),
    account_name: String(account_name).trim(),
    account_number: String(account_number).trim(),
    ifsc_code: String(ifsc_code).trim().toUpperCase(),
    notify_url,
    currency: 'INR',
    ext: ext ? String(ext) : String(merchant_order_id)
  };
  return callWatchPay('/api/v1/payout/create', payload);
}

/**
 * 5. Query Withdrawal Status: POST {base_url}/api/v1/payout/query
 */
async function queryPayout(merchant_order_id, timeoutMs = 5000) {
  return callWatchPay('/api/v1/payout/query', {
    merchant_order_id: String(merchant_order_id)
  }, timeoutMs);
}

module.exports = {
  getWatchPayConfig,
  generateSignature,
  verifySignature,
  tryExtractUpiFromPayUrl,
  createDeposit,
  queryDeposit,
  bindUtr,
  createPayout,
  queryPayout
};
