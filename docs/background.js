// --- Skinpock (www — HMAC, for secondary endpoints like currency) ---

const SKINPOCK_KEY = 'sP_hM4c_8xKq2VnL7pRj9TwYf5mDc3Zb6gNu1XeA0sHi';
const SKINPOCK_BASE = 'https://www.skinpock.com';

async function hmacHeaders(path) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(SKINPOCK_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const timestamp = Date.now().toString();
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map(b => b.toString(16).padStart(2, '0')).join('');
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}:${path}:${nonce}`));
  const signature = Array.from(new Uint8Array(sig))
    .map(b => b.toString(16).padStart(2, '0')).join('');
  return { 'x-hmac-signature': signature, 'x-hmac-timestamp': timestamp, 'x-hmac-nonce': nonce };
}

async function skinpockFetch(path, params = {}) {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params).filter(([, v]) => v != null))
  ).toString();
  const url = qs ? `${SKINPOCK_BASE}${path}?${qs}` : `${SKINPOCK_BASE}${path}`;
  const res = await fetch(url, {
    headers: {
      'Accept': 'application/json, text/plain, */*',
      'Cookie': 'game=cs2; NEXT_LOCALE=en',
      'Referer': 'https://www.skinpock.com/',
      ...(await hmacHeaders(path)),
    },
  });
  if (!res.ok) throw new Error(`Skinpock ${res.status}: ${await res.text()}`);
  return res.json();
}

// --- Skinpock API v2 (api.skinpock.com — inventory + prices) ---
// api.skinpock.com requires browser verification (403 browser_proof_required),
// which only the site's own page scripts satisfy. The request therefore runs
// inside a real skinpock.com tab, where the page's patched fetch adds the proof.

const MARKETS = 'tradeit,skinflow,dmarket,buff,youpin,skinport,skinbaron,skinland,haloskins,csfloat';

const CHALLENGE_WAIT_MS = 45_000; // max time to let the tab process Skinpock's challenge
const CHALLENGE_POLL_MS = 2_500;

// Resolves when the tab is 'complete' (or after a short cap, so a stuck tab can't hang us).
async function waitTabComplete(tabId, capMs = 10_000) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.status === 'complete') return;
  await new Promise(resolve => {
    const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(t); resolve(); };
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, capMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Returns { tab, created }. `created` tells the caller it owns the tab and may close it.
async function getSkinpockTab() {
  const [existing] = await chrome.tabs.query({ url: 'https://www.skinpock.com/*' });
  const created = !existing;
  const tab = existing ?? await chrome.tabs.create({ url: 'https://www.skinpock.com/', active: false });
  if (tab.status === 'complete') return { tab, created };

  await new Promise(resolve => {
    function listener(tabId, info) {
      if (tabId !== tab.id || info.status !== 'complete') return;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
  return { tab, created };
}

async function skinpockInventory(steamId) {
  const params = new URLSearchParams({
    game: 'cs2',
    refresh: '0',
    view: 'inventory-page',
    markets: MARKETS,
  });
  const path = `/api/v2/inventories/${encodeURIComponent(steamId)}`;
  const url = `https://api.skinpock.com${path}?${params}`;
  const { tab, created } = await getSkinpockTab();

  const run = async () => {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: async url => {
        try {
          const res = await fetch(url, {
            headers: { 'Accept': 'application/json' },
            credentials: 'omit',
          });
          return { status: res.status, body: await res.text() };
        } catch (e) {
          return { status: 0, body: `fetch error: ${e?.message ?? e}` };
        }
      },
      args: [url],
    });
    return injection?.result ?? null;
  };

  let result;
  let keepTab = false;
  try {
    // The tab may still be solving Skinpock's challenge (page reloads, proof not ready yet).
    // Keep retrying until it succeeds or the deadline passes, instead of failing right away.
    const deadline = Date.now() + CHALLENGE_WAIT_MS;
    while (true) {
      try {
        result = await run();
      } catch {
        result = null; // tab navigated/reloaded mid-script
      }
      // status 0 = fetch blocked (e.g. Cloudflare challenge page whose CSP forbids api.skinpock.com)
      const pending = !result || result.status === 0 || result.body.includes('browser_proof_required');
      if (!pending || Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, CHALLENGE_POLL_MS));
      await waitTabComplete(tab.id);
    }
    if (!result) throw new Error('Skinpock: a aba não retornou resultado (página recarregando ou verificação pendente)');

    if (result.status === 0 || result.body.includes('browser_proof_required')) {
      keepTab = true;
      await chrome.tabs.update(tab.id, { active: true });
      throw new Error('Skinpock exige verificação de navegador: conclua na aba da Skinpock e tente de novo');
    }
  } finally {
    // Close only a tab we opened; leave the user's own Skinpock tab alone
    if (created && !keepTab) await chrome.tabs.remove(tab.id).catch(() => {});
  }
  if (result.status !== 200) throw new Error(`Skinpock ${result.status}: ${result.body}`);
  const data = JSON.parse(result.body);
  if (!Array.isArray(data?.items)) throw new Error('Unexpected Skinpock response');
  return data.items;
}

// --- History (inline — service workers cannot import scripts) ---

const MAX_DAYS = 365;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86_400_000);
}

function addDays(dateStr, n) {
  const d = new Date(dateStr);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function recordTotal(items) {
  const totalSteam  = items.reduce((s, i) => s + (i.priceSteam  ?? 0) * (i.count ?? 1), 0) || null;
  const totalMarket = items.reduce((s, i) => s + (i.priceMarket ?? 0) * (i.count ?? 1), 0) || null;
  await recordPrices([{ name: '__total__', priceSteam: totalSteam, priceMarket: totalMarket }]);
}

async function recordPrices(items) {
  const date = today();
  const keys = items.map(i => `ph:${i.name}`);
  const stored = await chrome.storage.local.get(keys);
  const updates = {};

  for (const item of items) {
    const key = `ph:${item.name}`;
    let rec = stored[key];

    if (!rec) {
      rec = { start: date, s: [item.priceSteam], m: [item.priceMarket] };
    } else {
      const gap = daysBetween(rec.start, date);
      if (gap < 0) continue;
      while (rec.s.length <= gap) { rec.s.push(null); rec.m.push(null); }
      rec.s[gap] = item.priceSteam;
      rec.m[gap] = item.priceMarket;
      if (rec.s.length > MAX_DAYS) {
        const trim = rec.s.length - MAX_DAYS;
        rec.s = rec.s.slice(trim);
        rec.m = rec.m.slice(trim);
        rec.start = addDays(rec.start, trim);
      }
    }
    updates[key] = rec;
  }
  await chrome.storage.local.set(updates);
}

// --- Steam login ---

function steamIdFromCookie(cookieValue) {
  const decoded = decodeURIComponent(cookieValue);
  const steamId = decoded.split('||')[0];
  return /^\d{17}$/.test(steamId) ? steamId : null;
}

async function getSessionSteamId() {
  const cookie = await chrome.cookies.get({
    url: 'https://steamcommunity.com',
    name: 'steamLoginSecure',
  });
  return cookie ? steamIdFromCookie(cookie.value) : null;
}

async function steamLoginViaTab() {
  const tab = await chrome.tabs.create({
    url: 'https://steamcommunity.com/login/home/',
    active: true,
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(async () => {
      chrome.tabs.onUpdated.removeListener(listener);
      await chrome.tabs.remove(tab.id).catch(() => {});
      reject(new Error('Login timeout (2 min)'));
    }, 120_000);

    async function listener(tabId, info) {
      if (tabId !== tab.id || info.status !== 'complete') return;
      const steamId = await getSessionSteamId();
      if (!steamId) return;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      await chrome.tabs.remove(tab.id).catch(() => {});
      resolve(steamId);
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function steamLogin() {
  const existing = await getSessionSteamId();
  if (existing) return existing;
  const steamId = await steamLoginViaTab();
  await chrome.storage.local.set({ steamId });
  return steamId;
}

// --- Daily price refresh ---

async function dailyRefresh() {
  const { steamId } = await chrome.storage.local.get('steamId');
  if (!steamId) return;

  try {
    const items = await skinpockInventory(steamId);

    const toRecord = items.map(i => ({
      name:        i.markethashname,
      priceSteam:  parseFloat(i.pricelatest) || null,
      priceMarket: parseFloat(i.pricemix)    || null,
    }));

    await recordPrices(toRecord);

    // Record total using counts from the existing cache
    const { inventoryCache } = await chrome.storage.local.get('inventoryCache');
    if (inventoryCache?.items?.length) {
      const priceMap = new Map(toRecord.map(i => [i.name, i]));
      const updatedItems = inventoryCache.items.map(item => {
        const p = priceMap.get(item.name);
        return p ? { ...item, priceSteam: p.priceSteam, priceMarket: p.priceMarket } : item;
      });
      await Promise.all([
        recordTotal(updatedItems),
        chrome.storage.local.set({
          inventoryCache: { items: updatedItems, cachedAt: today() },
          lastRefresh: today(),
        }),
      ]);
    } else {
      await chrome.storage.local.set({ lastRefresh: today() });
    }
  } catch (e) {
    console.error('Daily refresh failed:', e.message);
  }
}

// Schedule daily alarm — recreate on install and on every service worker startup
// (MV3 service workers are terminated and restarted regularly; alarms survive but
// must be recreated here in case the extension was force-updated or reinstalled)
async function ensureAlarm() {
  const existing = await chrome.alarms.get('dailyRefresh');
  if (!existing) chrome.alarms.create('dailyRefresh', { periodInMinutes: 1440 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'dailyRefresh') dailyRefresh();
});

// --- Message handlers ---

const HANDLERS = {
  login: async () => {
    const steamId = await steamLogin();
    await chrome.storage.local.set({ steamId });
    return { steamId };
  },

  getStoredSteamId: async () => {
    const live = await getSessionSteamId();
    if (live) {
      await chrome.storage.local.set({ steamId: live });
      return { steamId: live };
    }
    const { steamId } = await chrome.storage.local.get('steamId');
    return { steamId: steamId ?? null };
  },

  inventoryHybrid: async ({ steamId }) => {
    const rawItems = await skinpockInventory(steamId);

    const result = rawItems
      .map(i => ({
        name:        i.markethashname,
        rarity:      i.rarity   ?? null,
        type:        i.quality  ?? null,
        tradable:    null,
        count:       parseInt(i.count, 10) || 1,
        priceSteam:  parseFloat(i.pricelatest) || null,
        priceMarket: parseFloat(i.pricemix)    || null,
      }))
      .sort((a, b) => {
        const av = (a.priceSteam ?? a.priceMarket ?? 0) * a.count;
        const bv = (b.priceSteam ?? b.priceMarket ?? 0) * b.count;
        return bv - av;
      });

    // Persist today's prices and cache the full result for the popup
    await Promise.all([
      recordPrices(result.map(i => ({
        name: i.name, priceSteam: i.priceSteam, priceMarket: i.priceMarket,
      }))),
      recordTotal(result),
      chrome.storage.local.set({ inventoryCache: { items: result, cachedAt: today() } }),
    ]);

    return result;
  },

  getInventoryCache: async () => {
    const { inventoryCache } = await chrome.storage.local.get('inventoryCache');
    return inventoryCache ?? null;
  },

  getHistory: async ({ name }) => {
    const stored = await chrome.storage.local.get(`ph:${name}`);
    return stored[`ph:${name}`] ?? null;
  },

  currencyList: () =>
    skinpockFetch('/api/currency/list'),

  inventoryHistory: ({ steamid }) =>
    skinpockFetch('/api/inventory-history', { steamid, game: 'cs2' }),
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = HANDLERS[message.action];
  if (!handler) {
    sendResponse({ error: `Unknown action: ${message.action}` });
    return false;
  }
  handler(message.params ?? {})
    .then(data => sendResponse({ data }))
    .catch(err => sendResponse({ error: err.message }));
  return true;
});
