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

async function fetchTextWithTimeout(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      signal: controller.signal
    });
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

function scanHtmlForPaymentDetails(html = '') {
  const text = String(html || '');
  const upiLinkMatch = text.match(/upi:\/\/pay\?[^"'\\s<>]+/i);
  const upiIdMatch = text.match(/[a-zA-Z0-9._-]{3,64}@(?:ybl|ibl|axl|oksbi|okaxis|okicici|okhdfcbank|paytm|ptyes|ptaxis|pthdfc|ptsbi|upi|apl|sbi|hdfcbank|icici|kotak|indus|federal|barodampay|fbl|mbkns|jio|airtel)/i);
  const qrMatch = text.match(/data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+/i);
  const iframeMatch = text.match(/<iframe[^>]+src=["']([^"']+)["']/i);
  return {
    upiLink: upiLinkMatch ? upiLinkMatch[0] : '',
    upiId: upiIdMatch ? upiIdMatch[0] : '',
    qrImage: qrMatch ? qrMatch[0] : '',
    embedUrl: iframeMatch ? iframeMatch[1].replace(/&amp;/g, '&') : ''
  };
}

/**
 * Live dynamic query of WatchPay's embedded cashier API (per orderNo).
 * Every deposit order returns its own fresh UPI ID, amount, remark, links & countdown.
 */
async function fetchToWalletOrderDetails(embedUrl, timeoutMs = 6000) {
  if (!embedUrl) return null;
  let parsed;
  try {
    parsed = new URL(embedUrl);
  } catch {
    return null;
  }
  const orderNo = parsed.searchParams.get('orderNo') || parsed.searchParams.get('order_no') || '';
  if (!orderNo) return null;
  const origin = parsed.origin;

  let lastMessage = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${origin}/prod-api/api/wallet/getOrder`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          'Accept': 'application/json'
        },
        body: JSON.stringify({ orderNo }),
        signal: controller.signal
      });
      const json = await resp.json().catch(() => null);
      const d = json && json.data;
      if (json && Number(json.code) === 200 && d) {
        const links = {};
        if (Array.isArray(d.payUpiLinkList)) {
          for (const item of d.payUpiLinkList) {
            const name = String(item.appName || item.name || item.type || '').toLowerCase();
            const url = item.payUrl || item.url || item.link || '';
            if (!url) continue;
            if (name.includes('paytm')) links.paytm = url;
            else if (name.includes('phone')) links.phonepe = url;
            else if (name.includes('gpay') || name.includes('google') || name.includes('tez')) links.gpay = url;
            else if (!links.upi) links.upi = url;
          }
        }

        const countDown = d.countDown !== undefined && d.countDown !== null ? Number(d.countDown) : NaN;
        if (d.upi || d.payUrl || Object.keys(links).length > 0 || attempt === 3) {
          return {
            orderNo: d.orderNo || orderNo,
            upstreamOrigin: origin,
            upiId: d.upi || '',
            remark: d.remark || d.orderNo || orderNo,
            payAmount: Number(d.payAmount || d.amount || 0),
            upiLink: d.payUrl || links.upi || '',
            paytmLink: links.paytm || '',
            phonepeLink: links.phonepe || '',
            gpayLink: links.gpay || '',
            expiresAtMs: Number.isFinite(countDown) && countDown >= 0 ? Date.now() + countDown * 1000 : null,
            upstreamStatus: Number(d.status || 1)
          };
        }
      } else {
        lastMessage = (json && json.message) || 'Payment channel temporarily busy';
        console.warn(`[WatchPay] getOrder attempt ${attempt}/3 for ${orderNo}: ${lastMessage}`);
      }
    } catch (err) {
      lastMessage = err.message;
      console.warn(`[WatchPay] fetchToWalletOrderDetails attempt ${attempt}/3 error:`, err.message);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 700));
  }

  return {
    orderNo,
    upstreamOrigin: origin,
    upiId: '',
    remark: orderNo,
    payAmount: 0,
    upiLink: '',
    paytmLink: '',
    phonepeLink: '',
    gpayLink: '',
    expiresAtMs: null,
    upstreamStatus: 0,
    busyMessage: lastMessage || 'Payment channel temporarily busy'
  };
}

/**
 * Submit UTR directly to the order's live upstream cashier API.
 */
async function submitToWalletUtr(upstreamOrigin, orderNo, utr) {
  if (!upstreamOrigin || !orderNo || !utr) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const resp = await fetch(`${upstreamOrigin}/prod-api/api/wallet/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        'Accept': 'application/json'
      },
      body: JSON.stringify({ utr: String(utr).trim(), orderNo: String(orderNo).trim() }),
      signal: controller.signal
    });
    return await resp.json();
  } catch (err) {
    console.warn('[WatchPay] submitToWalletUtr error:', err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extract fresh dynamic UPI / QR / Remark / deep-links from every WatchPay createDeposit response.
 */
async function extractWatchPayPaymentDetails(wpRes = {}) {
  const src = wpRes.data || wpRes || {};
  let upiLink = src.upi_link || src.upi_url || src.upi_intent || src.intent_url || src.deeplink || src.deep_link || '';
  let upiId = src.upi_id || src.vpa || src.upi || src.payee_vpa || '';
  let qrImage = src.qr_code || src.qr_url || src.qrcode || src.qr_image || '';
  let embedUrl = src.embed_url || '';
  let paytmLink = '';
  let phonepeLink = '';
  let gpayLink = '';
  let remark = src.remark || src.note || src.tn || '';
  let orderNo = '';
  let upstreamOrigin = '';
  let expiresAtMs = null;
  let busyMessage = '';
  const payUrl = src.pay_url || wpRes.pay_url || '';

  if (upiLink && !upiId) {
    const m = String(upiLink).match(/[?&]pa=([^&]+)/i);
    if (m) upiId = decodeURIComponent(m[1]);
  }

  if (payUrl && (!upiLink || !upiId) && !embedUrl) {
    try {
      const html = await fetchTextWithTimeout(payUrl, 5000);
      const found = scanHtmlForPaymentDetails(html);
      if (found.upiLink && !upiLink) upiLink = found.upiLink;
      if (found.upiId && !upiId) upiId = found.upiId;
      if (found.qrImage && !qrImage) qrImage = found.qrImage;
      if (found.embedUrl && !embedUrl) embedUrl = found.embedUrl;

      if (embedUrl) {
        const liveData = await fetchToWalletOrderDetails(embedUrl);
        if (liveData) {
          if (liveData.upiId) upiId = liveData.upiId;
          if (liveData.upiLink) upiLink = liveData.upiLink;
          if (liveData.paytmLink) paytmLink = liveData.paytmLink;
          if (liveData.phonepeLink) phonepeLink = liveData.phonepeLink;
          if (liveData.gpayLink) gpayLink = liveData.gpayLink;
          if (liveData.remark) remark = liveData.remark;
          if (liveData.orderNo) orderNo = liveData.orderNo;
          if (liveData.upstreamOrigin) upstreamOrigin = liveData.upstreamOrigin;
          if (liveData.expiresAtMs) expiresAtMs = liveData.expiresAtMs;
          if (liveData.busyMessage) busyMessage = liveData.busyMessage;
        }
      }
    } catch (err) {
      console.warn('[WatchPay Extract] Could not inspect pay_url:', err.message);
    }
  }

  return {
    payUrl,
    embedUrl: embedUrl || '',
    orderNo: orderNo || '',
    upstreamOrigin: upstreamOrigin || '',
    upiLink: upiLink || '',
    upiId: upiId || '',
    remark: remark || '',
    paytmLink: paytmLink || '',
    phonepeLink: phonepeLink || '',
    gpayLink: gpayLink || '',
    qrImage: qrImage || '',
    expiresAtMs,
    busyMessage
  };
}

/**
 * Legacy helper alias retained for compatibility.
 */
async function tryExtractUpiFromPayUrl(payUrl) {
  const details = await extractWatchPayPaymentDetails({ pay_url: payUrl });
  return {
    upi_intent: details.upiLink || null,
    upi_id: details.upiId || null,
    remark: details.remark || null
  };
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

module.exports = {
  getWatchPayConfig,
  generateSignature,
  verifySignature,
  fetchTextWithTimeout,
  scanHtmlForPaymentDetails,
  fetchToWalletOrderDetails,
  submitToWalletUtr,
  extractWatchPayPaymentDetails,
  tryExtractUpiFromPayUrl,
  createDeposit,
  queryDeposit,
  bindUtr
};
