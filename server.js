const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 自動判讀並只保留對購物車/階段有用的 Cookie 鍵名
const USEFUL_COOKIE_KEYS = [
  'cart',
  'cart_sig',
  'cart_currency',
  'localization',
  'shopify_client_id',
  '_shopify_s',
  '_shopify_y',
  '_shopify_essential',
  '_shopify_analytics',
  '_shopify_marketing'
];

function isUsefulCookieName(name) {
  const lower = name.toLowerCase();
  if (USEFUL_COOKIE_KEYS.includes(lower)) return true;
  if (lower.startsWith('ch-session') || lower.startsWith('ch-veil')) return true;
  if (lower.startsWith('_shopify_')) return true;
  return false;
}

// 解析任意 Cookie 字串並自動篩選出相關欄位，轉成標準 "k=v; k2=v2"
function normalizeCookieHeader(rawCookieStr) {
  if (!rawCookieStr || !rawCookieStr.trim()) return '';
  // 若使用者不小心連同 "Cookie:" 前綴一起貼上，自動清掉
  const cleaned = rawCookieStr.replace(/^cookie:\s*/i, '').trim();
  const jar = new Map();

  cleaned.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx <= 0) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) return;
    if (isUsefulCookieName(key)) {
      jar.set(key, val);
    }
  });

  // 如果篩選後為空（例如使用者貼了其他自訂 Session 名稱），則保留非明顯追蹤碼的項目
  if (jar.size === 0) {
    cleaned.split(';').forEach((part) => {
      const idx = part.indexOf('=');
      if (idx <= 0) return;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (!key) return;
      if (!/^(_ga|_gid|_fbp|_gcl|clid|muid|__cf)/i.test(key)) {
        jar.set(key, val);
      }
    });
  }

  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

// 讓每個通道在開搶前先向商店發一次 GET，自動取得初始 Session / 購物車 Cookie
async function bootstrapSlotCookie(origin, userProvidedCookie) {
  const normalizedUser = normalizeCookieHeader(userProvidedCookie);
  const headers = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8'
  };
  if (normalizedUser) headers.Cookie = normalizedUser;

  try {
    const res = await fetch(`${origin}/`, { headers });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const err = new Error('商店首頁 HTTP 429');
      err.status = 429;
      err.endpoint = '/';
      err.retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 120000)
        : 30000;
      throw err;
    }
    const jar = new Map();

    // 先放入使用者提供的有效 Cookie
    if (normalizedUser) {
      normalizedUser.split(';').forEach((p) => {
        const i = p.indexOf('=');
        if (i > 0) jar.set(p.slice(0, i).trim(), p.slice(i + 1).trim());
      });
    }

    // 再合併伺服器自動配發的 Set-Cookie
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    setCookies.forEach((sc) => {
      const kv = sc.split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) {
        const k = kv.slice(0, i).trim();
        const v = kv.slice(i + 1).trim();
        if (isUsefulCookieName(k) || !jar.size) {
          jar.set(k, v);
        }
      }
    });

    return Array.from(jar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  } catch (err) {
    if (err.status === 429) throw err;
    return normalizedUser;
  }
}

module.exports = { bootstrapSlotCookie };
