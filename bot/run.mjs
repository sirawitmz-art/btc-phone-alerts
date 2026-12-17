// BTC phone alerts: runs the real dashboard (index.html = v40.3) in headless Chrome,
// reads Track B (ไม้ 1 / ไม้ 2) and Track A (SMA 10/40) signals, pushes NEW ones to ntfy.
// Public Binance market data only. No API keys anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOPIC = process.env.NTFY_TOPIC || '';
const FORCE = process.env.FORCE_TEST === '1';
const DRY = process.env.DRY_RUN === '1';          // print instead of sending
const MOCK = process.env.MOCK_DIR || '';          // local test: serve klines from files
const DASH = process.env.DASH_URL || '';
const STATE = process.env.STATE_FILE || path.join(ROOT, 'state.json');
const TZ = 'Australia/Melbourne';
if (!TOPIC && !DRY) { console.error('Missing NTFY_TOPIC'); process.exit(1); }

const fmt = (x, d = 0) => x == null || isNaN(x) ? '–' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const melTime = ms => new Date(ms).toLocaleString('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const strip = s => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
st.fired = st.fired || {};
let changed = false;
const now = Date.now();
for (const k in st.fired) if (now - st.fired[k] > 10 * 864e5) { delete st.fired[k]; changed = true; }

async function push(title, message, priority = 3, tags = [], actions = null) {
  if (DRY) { console.log('\n[DRY ntfy]', title, '\n' + message + (actions ? '\n[buttons] ' + actions.map(a => a.label + ' → ' + a.body).join(' | ') : '')); return; }
  const body = { topic: TOPIC, title, message, priority, tags };
  if (actions) body.actions = actions;
  if (DASH) body.click = DASH;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      console.log('ntfy', r.status, title);
      if (r.ok) return;
    } catch (e) { console.log('ntfy error', String(e)); }
    await new Promise(r => setTimeout(r, 3000));
  }
  throw new Error('ntfy failed');
}

// ---------- data routing: Futures first, Spot (data-api.binance.vision) if Futures is blocked ----------
let SRC = 'futures', futBlocked = false;
const SPOT = 'https://data-api.binance.vision/api/v3';
function spotUrl(u) {
  const m = u.match(/\/fapi\/v1\/(klines|ticker\/24hr|ticker\/price|time)(\?.*)?$/);
  if (!m) return null;
  let q = m[2] || '';
  q = q.replace(/limit=(\d+)/, (_, n) => 'limit=' + Math.min(1000, +n));
  return SPOT + '/' + m[1] + q;
}
// v40.3: Futures lot sizes (BTC min 50 USDT → 0.002 BTC, ETH min 20). Spot has no equivalent, so serve a saved snapshot when fapi is blocked.
const EXINFO = path.join(ROOT, 'bot', 'fapi-exchangeinfo.json');
const exInfo = route => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(EXINFO, 'utf8') });
async function handleFapi(route) {
  const u = route.request().url();
  const isEx = /\/fapi\/v1\/exchangeInfo/.test(u);
  if (MOCK) {
    if (isEx) return exInfo(route);
    const ms = u.match(/klines\?symbol=(\w+)&interval=(\w+)/);
    if (ms && fs.existsSync(path.join(MOCK, ms[1] + '_' + ms[2] + '.json'))) return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(path.join(MOCK, ms[1] + '_' + ms[2] + '.json'), 'utf8') });
    const m = u.match(/klines\?symbol=BTCUSDT&interval=(\w+)/);
    if (m && fs.existsSync(path.join(MOCK, m[1] + '.json'))) return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(path.join(MOCK, m[1] + '.json'), 'utf8') });
    if (/ticker\/24hr/.test(u) && fs.existsSync(path.join(MOCK, 'ticker.json'))) return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(path.join(MOCK, 'ticker.json'), 'utf8') });
    return route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'mock' });
  }
  if (!futBlocked) {
    try {
      const r = await route.fetch({ timeout: 15000 });
      if (r.ok()) return route.fulfill({ response: r, headers: { ...r.headers(), 'access-control-allow-origin': '*' } });
      if ([451, 403].includes(r.status())) { futBlocked = true; console.log('Futures blocked here (' + r.status() + '), using Spot'); }
      else if (isEx) return exInfo(route);
      else return route.fulfill({ response: r });
    } catch (e) { console.log('fapi error', String(e)); futBlocked = true; }
  }
  if (isEx) return exInfo(route);
  const s = spotUrl(u);
  if (!s) return route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'no spot equivalent' });
  SRC = 'spot';
  try {
    const r = await route.fetch({ url: s, timeout: 15000 });
    return route.fulfill({ status: r.status(), contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
  } catch (e) { return route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: String(e) }); }
}

// ---------- run the dashboard ----------
const launch = { headless: true };
if (process.env.CHROME_CHANNEL) launch.channel = process.env.CHROME_CHANNEL;
const browser = await chromium.launch(launch);
let R;
try {
  const ctx = await browser.newContext({ timezoneId: TZ, locale: 'th-TH', viewport: { width: 1280, height: 900 } });
  if (process.env.FAKE_NOW) await ctx.clock.install({ time: Date.parse(process.env.FAKE_NOW) });   // local tests with archived klines only
  await ctx.addInitScript(`window.__CAP = ${+(process.env.CAPITAL || 37)};`);
  await ctx.addInitScript(() => {
    try { localStorage.setItem('btcdash_pin_v1', 'none'); } catch (e) {}
    // capital for the dashboard's "SL loss > 25% of capital = ไม่เข้า" rule (bot has no journal)
    try { const c = +(window.__CAP || 0); if (c > 0) { const a = JSON.parse(localStorage.getItem('btcdash_acct_v3') || '{}'); a.start = c; localStorage.setItem('btcdash_acct_v3', JSON.stringify(a)); } } catch (e) {}
    window.WebSocket = undefined;                       // polling only
    window.__N = [];
    window.Notification = class { static permission = 'granted'; static requestPermission() { return Promise.resolve('granted'); } constructor() {} };
  });
  await ctx.route('https://dash.local/**', r => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(ROOT, 'index.html')) }));
  await ctx.route(/https:\/\/fapi\.binance\.com\/.*/, handleFapi);
  await ctx.route(/https:\/\/(fstream|www)\.binance\.com\/.*/, r => r.abort());
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('pageerror', String(e).slice(0, 200)));
  await page.goto('https://dash.local/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => typeof LAB !== 'undefined' && LAB.side && (LAB.side[1] !== undefined || LAB.side[-1] !== undefined) && S.px > 0 && typeof smClosed === 'function' && (smClosed() || []).length > 45, null, { timeout: 90000, polling: 1000 });
  // v40.3: wait for the 6-coin SMA panel too (XRP BNB SOL ADA ETH XTZ). If a coin fails, carry on with what loaded.
  const COINS = ['XRPUSDT', 'BNBUSDT', 'SOLUSDT', 'ADAUSDT', 'ETHUSDT', 'XTZUSDT'];
  await page.waitForFunction(c => window.mcData && c.every(s => (window.mcData[s] || []).length >= 60), COINS, { timeout: 60000, polling: 1000 })
    .catch(() => console.log('coin data incomplete', ''));
  R = await page.evaluate(() => {
    const N = [];
    window.notifyOnce = (k, t, b) => { if (/^(sma|bgo|mc):/.test(k)) N.push({ k, t, b }); };
    try { smRender(); } catch (e) {}
    try { labRender(); } catch (e) {}
    try { if (typeof mcRender === 'function') mcRender(); } catch (e) {}
    // coin status for alerts + morning summary (same engine as the dashboard panel, closed daily candles only)
    const MCN = { XRPUSDT: 'XRP', BNBUSDT: 'BNB', SOLUSDT: 'SOL', ADAUSDT: 'ADA', ETHUSDT: 'ETH', XTZUSDT: 'XTZ' }, coins = [];
    try { for (const sym in MCN) { const all = (window.mcData || {})[sym]; if (!all || all.length < 60) { coins.push({ sym, name: MCN[sym], err: true }); continue; }
      const d = all.filter(b => b.t + 864e5 <= Date.now()), E = window.mcEng(d), p = E.pos;
      coins.push({ sym, name: MCN[sym], dir: p ? p.dir : 0, fresh: !!(p && p.i0 === d.length - 1), px: all[all.length - 1].c, e: p ? p.e : null }); } } catch (e) {}
    // ticket text of fresh coin cards (min lot from Binance filters, SL, risk)
    const tk = {}; try { document.querySelectorAll('#mc_grid .mcc.fresh').forEach(c => { const n = (c.querySelector('.mctop b') || {}).textContent; const t = c.querySelector('.mctk'); if (n && t) tk[n] = t.innerHTML.replace(/<button[^>]*>[^<]*<\/button>/g, '').replace(/<br\s*\/?>/g, ' · ').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim(); }); } catch (e) {}   // panel may be folded, so innerHTML not innerText
    const o = labBase();
    // v39: the dashboard shows two cards, ไม้ 1 (trend) and ไม้ 2 (wave leg), after b47Fix (cost / 25%-capital / สวน rules)
    const pick = e => { if (!e) return null; let eta = ''; try { eta = b38Eta(e, o); } catch (_) {}
      return { vk: e.vk, vt: e.vt, key: e.key, s: e.s, kind: e.kind ? e.kind.k : null, ctr: !!e.ctr, grid: !!e.grid, entry: e.entry, rung: e.rung, SL: e.SL, TP: e.TP, qty: e.qty, lev: e.lev, liq: e.liq, slPct: e.slPct, gainU: e.gainU, lossU: e.lossU, netR: e.netR, status: e.status, eta }; };
    let plans = [];
    if (typeof b47Plans === 'function' && LAB.wv) {
      const cand = [LAB.side[1], LAB.side[-1], (LAB.alt || {})[1], (LAB.alt || {})[-1]];
      const E1 = cand.find(e => e && e.kind && e.kind.k === 1) || null;
      plans = b47Plans(o, E1, LAB.wv).map((p, i) => { const e = typeof b47Fix === 'function' ? b47Fix(p.e) : p.e; const x = pick(e); if (x) { x.slot = i + 1; x.T = p.T; } return x; }).filter(Boolean);
    } else {
      for (const T of [1, -1]) { const x = pick(LAB.side[T]); if (x) { x.slot = x.kind || 0; x.T = T; plans.push(x); } }
    }
    const side = {}; for (const T of [1, -1]) side[T] = pick(LAB.side[T]);
    const alt = {};
    const fc = LAB.fc || {};
    const lastD = (smClosed() || []).slice(-1)[0];
    return { coins, tk, px: S.px, N, plans, side, alt, fav: LAB.fav, box: LAB.box ? { kind: LAB.box.kind, D: LAB.box.D, U: LAB.box.U } : null,
      fc: { dir: fc.dir, target: fc.target, why: fc.why }, dirD: o ? o.dirD : null, dir4: o ? o.dir4 : null, wc: o && o.wc ? o.wc.txt : '',
      smTitle: (document.getElementById('sm_title') || {}).textContent || '', lastDaily: lastD ? lastD.t : null,
      k15: (S.k['15m'] || []).slice(-1)[0]?.t, title: (document.getElementById('b_title') || {}).textContent || '' };
  });
} catch (e) {
  console.error('dashboard run failed', e);
  const key = 'err:' + Math.floor(now / (6 * 36e5));
  if (!st.fired[key]) { await push('⚠ บอท BTC ดึงข้อมูลไม่ได้', 'รอบนี้ล้มเหลว จะลองใหม่รอบหน้าเอง\n' + String(e.message || e).slice(0, 200) + '\nถ้าเห็นข้อความนี้ซ้ำหลายครั้ง บอก Claude', 3, ['warning']); st.fired[key] = now; changed = true; }
  if (changed) fs.writeFileSync(STATE, JSON.stringify(st, null, 1) + '\n');
  await browser.close();
  process.exit(0);
}
await browser.close();
if (DRY && process.env.TEST_GO) { const e = R.plans[+process.env.TEST_GO - 1]; if (e) e.vk = 'go'; R.N.push({ k: 'sma:test:1', t: '▲ SMA 10/40 → LONG', b: 'แท่งรายวันปิด 1 · SL 2 · 0.002 BTC 5x · ถามก่อนเปิดออเดอร์' }); }
if (DRY && process.env.TEST_MC) R.N.push({ k: 'mc:XRPUSDT:test:1', t: '▲ XRP SMA 10/40 → LONG', b: 'แท่งรายวันปิด 1.0000 · SL 0.9000 · ถามก่อนเปิดออเดอร์' });
console.log(JSON.stringify({ coins: R.coins, tk: R.tk, src: SRC, px: R.px, fav: R.fav, box: R.box, fc: R.fc, dirD: R.dirD, plans: R.plans, notes: R.N, sma: R.smTitle, title: R.title }, null, 1));

const srcLine = SRC === 'spot' ? '⚠ ใช้ราคา Spot (เซิร์ฟเวอร์ดึง Futures ไม่ได้) ตัวเลขอาจต่างจากแดชบอร์ด ~$10–50 เช็กแดชบอร์ดก่อนเข้า' : '';
const vkTxt = { go: 'เข้าได้', wait: 'รอ/ตั้งรอได้', late: 'ไม่ทันแล้ว', no: 'ยังไม่เข้า', off: 'ไม่เล่น' };

// ---------- B day rule from one-tap ✅/❌ buttons (logged as messages 'win|loss <key>' in the ntfy topic, no keys) ----------
const dayOf = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: TZ });
const today = dayOf(now);
let dayRes = {};                       // tradeKey -> 'win' | 'loss' (last tap wins)
async function readLog() {
  if (MOCK || !TOPIC) return;
  try {
    const r = await fetch('https://ntfy.sh/' + TOPIC + '/json?poll=1&since=24h');
    const txt = await r.text();
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch (_) { continue; }
      if (m.event !== 'message' || dayOf(m.time * 1000) !== today) continue;
      const [res, k] = String(m.message || '').trim().split(/\s+/);
      if (res === 'win' || res === 'loss') dayRes[k || ('x' + m.id)] = res;
    }
  } catch (e) { console.log('log read failed', String(e)); }
}
await readLog();
if (process.env.TEST_LOG) for (const [i, x] of process.env.TEST_LOG.split(',').entries()) dayRes['t' + i] = x;
const nLoss = Object.values(dayRes).filter(x => x === 'loss').length, nTrades = Object.keys(dayRes).length;
// v39.24 (Mark 15 Dec "หยุดไปก่อน"): Track B alerts OFF. Set env B_ALERTS=on to bring them back.
const B_OFF = process.env.B_ALERTS !== 'on';
const bStop = nLoss >= 2 || nTrades >= 3;
console.log('B today', { nTrades, nLoss, bStop });
if (!B_OFF && bStop && !st.fired['stop:' + today]) {
  await push('🛑 หยุด B วันนี้', (nLoss >= 2 ? 'แพ้ครบ ' + nLoss + ' ไม้แล้ว' : 'เทรดครบ ' + nTrades + ' ไม้แล้ว') + ' (ตามกฎ)\nบอทจะไม่เตือน B จนถึงพรุ่งนี้ · SMA ยังเตือนตามปกติ', 4, ['octagonal_sign']);
  st.fired['stop:' + today] = now; changed = true;
}
// Buttons post back into the MAIN topic so Mark sees an instant "logged" notification on his phone.
const tapActions = key => [
  { action: 'http', label: '✅ ชนะ', url: 'https://ntfy.sh/' + TOPIC, method: 'POST', headers: { Title: 'Logged', Tags: 'memo', Priority: '2' }, body: 'win ' + key + ' · บันทึกแล้ว ✅ ชนะ (บอทนับให้รอบถัดไป)', clear: true },
  { action: 'http', label: '❌ แพ้', url: 'https://ntfy.sh/' + TOPIC, method: 'POST', headers: { Title: 'Logged', Tags: 'memo', Priority: '2' }, body: 'loss ' + key + ' · บันทึกแล้ว ❌ แพ้ (บอทนับให้รอบถัดไป)', clear: true }];

// ---------- Track B: new "go" signals (one per card: ไม้ 1 / ไม้ 2) ----------
const goNow = R.plans.filter(e => e.vk === 'go');
for (const e of R.plans) {
  if (B_OFF || e.vk !== 'go' || bStop) continue;
  const key = 'bgo:' + e.key;
  if (st.fired[key]) continue;
  // v39.18 (Mark 10 Dec): grid card keys change when the 1H box edges move, so the same trade re-alerted every hour.
  // One loud alert per card slot + side: skip if we alerted it < 6h ago and the entry moved < 300.
  st.go = st.go || {};
  const gs = e.slot + ':' + e.T, pg = st.go[gs];
  if (pg && now - pg.t < 6 * 36e5 && Math.abs(pg.e - e.entry) < 300) { console.log('skip repeat go', key, 'same as', pg.k); st.fired[key] = now; changed = true; continue; }
  const T = e.T, L = T > 0, other = R.plans.find(x => x !== e);
  const title = (L ? '▲ B LONG' : '▼ B SHORT') + ' · ไม้ ' + e.slot + (e.ctr ? ' สวนเทรนด์' : '') + (e.grid ? ' (กรอบ)' : '') + ' เข้าได้';
  const lines = [
    (e.grid ? 'ตั้ง Limit ' + (L ? 'Buy ' : 'Sell ') : 'เข้า ~') + fmt(e.entry),
    'SL ' + fmt(e.SL) + ' (' + (e.slPct || 0).toFixed(2) + '%) · TP ' + fmt(e.TP) + ' (+' + fmt(Math.abs(e.TP - e.entry)) + ')',
    fmt(e.qty, 3) + ' BTC · ' + e.lev + 'x Isolated · ได้ ~+' + fmt(e.gainU, 2) + ' / เสีย ~−' + fmt(e.lossU, 2) + ' USDT' + (isFinite(e.netR) ? ' (ได้:เสีย ' + e.netR.toFixed(1) + ':1)' : ''),
    'ราคาตอนนี้ ' + fmt(R.px) + ' · ' + melTime(now) + ' (เมลเบิร์น)',
    e.eta ? '⏱ ' + strip(e.eta) : '',
    e.ctr ? '⚠ สวนเทรนด์รายวัน: เป้าสั้น ออกไว' : '',
    other ? 'ไม้ ' + other.slot + ': ' + (other.T > 0 ? 'LONG ' : 'SHORT ') + vkTxt[other.vk] : '',
    goNow.length > 1 && goNow.every(x => x.T === T) ? 'ไม้ 1 กับไม้ 2 ฝั่งเดียวกัน · เข้าแค่ไม้เดียว ไม่ซ้อน' : '',
    st.lastSide && st.lastSide[T] && now - st.lastSide[T] < 6 * 36e5 ? '⚠ เพิ่งเตือน' + (L ? ' LONG' : ' SHORT') + ' ไปเมื่อ ' + melTime(st.lastSide[T]) + ' ถ้าเข้าไปแล้วอย่าเข้าซ้อน' : '',
    'ไม่ทันถ้าราคาวิ่งเลยไปแล้ว',
    'วันนี้บันทึกแล้ว ' + nTrades + '/3 ไม้ · แพ้ ' + nLoss + '/2 · ปิดไม้แล้วกดปุ่ม ✅/❌ ด้านล่าง',
    'B ยังไม่ผ่าน backtest · Mark กดเอง ตั้ง SL พร้อมเปิด',
    srcLine];
  await push(title, lines.filter(Boolean).join('\n'), 5, [L ? 'green_circle' : 'red_circle'], tapActions(e.key));
  st.fired[key] = now; st.lastSide = st.lastSide || {}; st.lastSide[T] = now; st.go[gs] = { k: e.key, e: Math.round(e.entry), t: now }; changed = true;
}

// ---------- Track B: quiet heads-up when a NEW card appears that is still waiting (wait / late) ----------
// v39.16 (Mark 9 Dec): low priority (no sound), one per card; the loud alert still comes when it turns 'go'.
st.hu = st.hu || {};
for (const e of R.plans) {
  if (B_OFF || bStop || !(e.vk === 'wait' || e.vk === 'late') || !isFinite(e.entry)) continue;
  const slot = e.slot + ':' + e.T, prev = st.hu[slot];
  if (prev && (prev.k === e.key || (Math.abs(prev.e - e.entry) < 300 && now - prev.t < 3 * 36e5))) continue;
  const L = e.T > 0;
  const title = '📋 การ์ดใหม่ · ไม้ ' + e.slot + ' ' + (L ? '▲ LONG' : '▼ SHORT') + (e.ctr ? ' สวนเทรนด์' : '') + ' · ' + vkTxt[e.vk];
  const lines = [
    (e.grid ? 'ตั้ง Limit ' + (L ? 'Buy ' : 'Sell ') : 'รอเข้าแถว ') + fmt(e.entry) + ' · SL ' + fmt(e.SL) + ' · TP ' + fmt(e.TP) + (isFinite(e.netR) ? ' (ได้:เสีย ' + e.netR.toFixed(1) + ':1)' : ''),
    strip(e.vt || ''),
    'ราคาตอนนี้ ' + fmt(R.px) + ' · ' + melTime(now) + ' (เมลเบิร์น)',
    'ยังไม่ต้องเข้า · บอทจะเด้งดังอีกครั้งเมื่อการ์ดนี้ "เข้าได้"',
    srcLine];
  await push(title, lines.filter(Boolean).join('\n'), 2, ['clipboard']);
  st.hu[slot] = { k: e.key, e: Math.round(e.entry), t: now }; changed = true;
}

// ---------- Track A: SMA 10/40 new cross (dashboard's own notifyOnce key) ----------
for (const n of R.N.filter(x => x.k.startsWith('sma:'))) {
  if (st.fired[n.k]) continue;
  await push('A · ' + n.t, n.b + '\n' + melTime(now) + ' (เมลเบิร์น)\n' + srcLine, 5, ['chart_with_upwards_trend']);
  st.fired[n.k] = now; changed = true;
}

// ---------- Track A (6 coins): SMA 10/40 new cross (dashboard v40.3 'mc:' key) ----------
for (const n of R.N.filter(x => x.k.startsWith('mc:'))) {
  if (st.fired[n.k]) continue;
  const name = (n.t.match(/[▲▼]\s*(\w+)/) || [])[1], t = name && R.tk[name];
  await push('A · ' + n.t, [n.b, t ? '🎫 ขนาดเล็กสุด: ' + t.replace(/^.*?ถามก่อนเปิดออเดอร์ · /, '') : '', 'เข้าเฉพาะวันที่เส้นตัด · เข้าใกล้ราคาปิดให้มากที่สุด', melTime(now) + ' (เมลเบิร์น)', srcLine].filter(Boolean).join('\n'), 5, ['chart_with_upwards_trend']);
  st.fired[n.k] = now; changed = true;
}

// ---------- daily 8 AM Melbourne summary (proves the bot is alive) or manual test ----------
const hourMel = +new Date(now).toLocaleString('en-US', { timeZone: TZ, hour: '2-digit', hour12: false });
const day = new Date(now).toLocaleDateString('en-CA', { timeZone: TZ });
if (FORCE || (hourMel >= 8 && hourMel < 11 && st.daily !== day)) {
  const sd = e => e.vk === 'off' && e.slot === 2 ? 'ไม้ 2: ไม่มีใบสั่ง (ยังไม่มีวิธีระหว่างวันที่ผ่าน backtest)' : 'ไม้ ' + e.slot + ' ' + (e.T > 0 ? '▲ LONG' : '▼ SHORT') + ': ' + vkTxt[e.vk] + (e.vk === 'go' ? ' · เข้า ' : ' · (ถ้าครบเงื่อนไข) เข้า ') + fmt(e.entry) + ' SL ' + fmt(e.SL) + ' TP ' + fmt(e.TP);
  const msg = [
    B_OFF ? 'ℹ สรุปข้อมูลเท่านั้น · แจ้งเตือนดังมีแค่ A (SMA เส้นตัด)' : 'ℹ สรุปข้อมูลเท่านั้น ไม่ใช่สัญญาณเข้า · เข้าเฉพาะตอนมีแจ้งเตือนดัง "เข้าได้"',
    'ราคา ' + fmt(R.px) + ' · ' + melTime(now),
    R.box ? 'ภาพใหญ่: ออกข้าง ' + R.box.kind + ' ' + fmt(R.box.D) + '–' + fmt(R.box.U) : 'รายวัน ' + (R.dirD > 0 ? 'ขึ้น' : R.dirD < 0 ? 'ลง' : 'ออกข้าง') + ' · 4H ' + (R.dir4 > 0 ? 'ขึ้น' : R.dir4 < 0 ? 'ลง' : 'ออกข้าง'),
    R.fc && R.fc.target ? 'ขาถัดไป: ' + (R.fc.dir > 0 ? '▲ ขึ้น' : '▼ ลง') + 'ไปแถว ' + fmt(R.fc.target) : '',
    ...(B_OFF ? ['B: ปิดแจ้งเตือนไว้ (Mark 15 ธ.ค.)'] : R.plans.map(sd)),
    'A (SMA): ' + strip(R.smTitle),
    (R.coins || []).length ? 'เหรียญ: ' + R.coins.map(c => c.name + ' ' + (c.err ? 'โหลดไม่ได้' : c.dir > 0 ? '▲' + (c.fresh ? ' ใหม่!' : '') : c.dir < 0 ? '▼' + (c.fresh ? ' ใหม่!' : '') : '–')).join(' · ') : '',
    B_OFF ? '' : 'B วันนี้: ' + nTrades + '/3 ไม้ · แพ้ ' + nLoss + '/2' + (bStop ? ' · หยุดแล้ว' : ''),
    srcLine || 'ข้อมูล Binance Futures',
    'บอทเช็กทุก ~10 นาที เตือนเฉพาะสัญญาณใหม่'];
  await push(FORCE ? '✅ ทดสอบแจ้งเตือน BTC' : '☀ สรุปเช้า BTC', msg.filter(Boolean).join('\n'), 2, ['spiral_notepad']);
  if (!FORCE) { st.daily = day; changed = true; }
}

if (changed && (!DRY || process.env.STATE_FILE)) fs.writeFileSync(STATE, JSON.stringify(st, null, 1) + '\n');
console.log('done', { src: SRC, changed });
