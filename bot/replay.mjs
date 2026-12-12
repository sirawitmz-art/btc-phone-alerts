// Consistency replay (v39.20): load the dashboard at many past times (every 15 min) with real klines
// and check that the B headline, the ไม้1/ไม้2 cards (= what the bot alerts on) and the ไม้ก่อนหน้า list never disagree.
// Usage: node bot/replay.mjs <html> [<html> ...]   env: START, END (ISO), STEP_MIN (15), DATA_DIR (local json) else fetch Spot.
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright-core')); } catch (e) { ({ chromium } = require('playwright')); }

const IV = { '15m': 9e5, '30m': 18e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
const NEED = { '15m': 500, '30m': 500, '1h': 1000, '4h': 300, '1d': 400 };
const START = Date.parse(process.env.START || '2026-12-09T00:00:00Z');
const END = Math.min(Date.parse(process.env.END || new Date().toISOString()), Date.now());
const STEP = (+process.env.STEP_MIN || 15) * 6e4;
const files = process.argv.slice(2);

async function getJ(u) { for (let i = 0; i < 4; i++) { try { const r = await fetch(u); if (r.ok) return r.json(); } catch (e) {} await new Promise(r => setTimeout(r, 1500)); } throw new Error('fetch ' + u); }
async function load(iv) {
  if (process.env.DATA_DIR) return JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, (process.env.DATA_PREFIX || 'mock_') + iv + '.json'), 'utf8')).map(k => [+k[0], +k[1], +k[2], +k[3], +k[4], +k[5]]);
  const want = START - NEED[iv] * IV[iv] - 5 * IV[iv];
  let out = [], end = END;
  while (true) {
    const a = await getJ(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=${iv}&limit=1000&endTime=${end}`);
    if (!a.length) break;
    out = a.map(k => [+k[0], +k[1], +k[2], +k[3], +k[4], +k[5]]).concat(out);
    if (a[0][0] <= want || a.length < 1000) break;
    end = a[0][0] - 1;
  }
  return out;
}
const D = {};
for (const iv of Object.keys(IV)) { D[iv] = await load(iv); console.log('data', iv, D[iv].length, new Date(D[iv][0][0]).toISOString(), '→', new Date(D[iv].at(-1)[0]).toISOString()); }
const last15 = D['15m'].at(-1)[0] + IV['15m'];

// klines as the exchange would have returned them at time `now`: closed bars + the running bar built from closed 15m bars
function bars(iv, now, limit) {
  const d = IV[iv], a = D[iv].filter(k => k[0] + d <= now);
  const open = Math.floor(now / d) * d;
  if (iv !== '15m') {
    const parts = D['15m'].filter(k => k[0] >= open && k[0] + IV['15m'] <= now);
    if (parts.length) a.push([open, parts[0][1], Math.max(...parts.map(k => k[2])), Math.min(...parts.map(k => k[3])), parts.at(-1)[4], parts.reduce((s, k) => s + k[5], 0)]);
  }
  return a.slice(-limit).map(k => [k[0], String(k[1]), String(k[2]), String(k[3]), String(k[4]), String(k[5]), k[0] + d - 1, '0', 100, '0', '0', '0']);
}

const browser = await chromium.launch(process.env.CHROME_CHANNEL ? { headless: true, channel: process.env.CHROME_CHANNEL } : { headless: true });
const TZ = 'Australia/Melbourne';
const mel = t => new Date(t).toLocaleString('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit' });
const summary = {};
for (const file of files) {
  const html = fs.readFileSync(file);
  const name = path.basename(file);
  const ctx = await browser.newContext({ timezoneId: TZ, locale: 'th-TH', viewport: { width: 1280, height: 900 } });
  let NOW = START;
  await ctx.addInitScript(() => {
    try { localStorage.setItem('btcdash_pin_v1', 'none'); const a = JSON.parse(localStorage.getItem('btcdash_acct_v3') || '{}'); a.start = 37; localStorage.setItem('btcdash_acct_v3', JSON.stringify(a)); } catch (e) {}
    window.WebSocket = undefined;
    window.Notification = class { static permission = 'granted'; static requestPermission() { return Promise.resolve('granted'); } constructor() {} };
  });
  await ctx.route('https://dash.local/**', r => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
  await ctx.route(/https:\/\/fapi\.binance\.com\/.*/, r => {
    const u = r.request().url(), h = { 'access-control-allow-origin': '*' };
    const m = u.match(/klines\?symbol=BTCUSDT&interval=(\w+)&limit=(\d+)/);
    if (m && !/endTime=/.test(u)) return r.fulfill({ status: 200, contentType: 'application/json', headers: h, body: JSON.stringify(bars(m[1], NOW, +m[2])) });
    if (m) return r.fulfill({ status: 200, contentType: 'application/json', headers: h, body: '[]' });
    if (/ticker\/24hr/.test(u)) { const b = bars('15m', NOW, 96); const px = +b.at(-1)[4], p0 = +b[0][1]; return r.fulfill({ status: 200, contentType: 'application/json', headers: h, body: JSON.stringify({ symbol: 'BTCUSDT', lastPrice: String(px), priceChange: String(px - p0), priceChangePercent: String((px / p0 - 1) * 100), highPrice: String(Math.max(...b.map(k => +k[2]))), lowPrice: String(Math.min(...b.map(k => +k[3]))), volume: '0', quoteVolume: '0' }) }); }
    return r.fulfill({ status: 503, headers: h, body: 'replay' });
  });
  await ctx.route(/https:\/\/(fstream|www)\.binance\.com\/.*/, r => r.abort());
  await ctx.route(/https:\/\/api\.alternative\.me\/.*/, r => r.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'replay' }));
  const V = [], shownLate = new Map(), stats = { steps: 0, errors: 0, lateOk: 0, go: 0, headEnter: 0 };
  for (let t = START; t <= Math.min(END, last15); t += STEP) {
    NOW = t + 5000;
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 160)));
    await page.clock.setFixedTime(new Date(NOW));
    let R;
    try {
      await page.goto('https://dash.local/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForFunction(() => typeof LAB !== 'undefined' && LAB.side && (LAB.side[1] !== undefined || LAB.side[-1] !== undefined) && S.px > 0, null, { timeout: 60000, polling: 500 });
      R = await page.evaluate(() => {
        try { labRender(); } catch (e) {}
        const o = labBase();
        const cand = [LAB.side[1], LAB.side[-1], (LAB.alt || {})[1], (LAB.alt || {})[-1]];
        const E1 = cand.find(e => e && e.kind && e.kind.k === 1) || null;
        // exactly what the phone bot reads (bot/run.mjs)
        const plans = b47Plans(o, E1, LAB.wv).map((p, i) => { const e = b47Fix(p.e); return e ? { slot: i + 1, T: p.T, vk: e.vk, vt: e.vt, entry: e.entry, SL: e.SL, TP: e.TP, key: e.key } : { slot: i + 1, T: p.T, vk: null }; });
        let store = []; try { store = JSON.parse(localStorage.getItem('btcdash_bsig_v1') || '[]'); } catch (e) {}
        return { px: S.px, title: ($('b_title') || {}).textContent || '', plans,
          prev: (LAB.prevSig || []).map(g => ({ key: g.key, src: g.src, T: g.T, k: g.k, b: g._b, bc: g._bc, entry: g.entry, SL: g.SL, TP: g.TP, ok: !!(g._late && g._late.ok), r: g._late ? g._late.r : null })),
          store: store.map(x => x.key) };
      });
    } catch (e) { errs.push('load: ' + String(e.message || e).slice(0, 120)); }
    await page.close();
    stats.steps++;
    const at = mel(NOW);
    if (errs.length) { stats.errors++; V.push(`${at} ERROR ${errs.join(' | ')}`); }
    if (!R) continue;
    const head = R.title.replace(/\s+/g, ' ');
    const card = (slot) => R.plans.find(p => p.slot === slot);
    // A) headline "ยังเข้าทัน → SIDE ตามไม้ k" while the same ไม้ card (same side) says no/off
    const mA = head.match(/ยังเข้าทัน → (LONG|SHORT) ตามไม้ (\d)/);
    if (mA) { stats.headEnter++; const T = mA[1] === 'LONG' ? 1 : -1, c = card(+mA[2]);
      if (c && c.T === T && ['no', 'off'].includes(c.vk)) V.push(`${at} A headline "${mA[0]}" but card ไม้${mA[2]} ${mA[1]} = ${c.vk} (${(c.vt || '').slice(0, 60)})`); }
    // B) headline says enter now (ครบเงื่อนไข / ถึงโซนกรอบ) but no card of that side is go
    const mB = head.match(/(ครบเงื่อนไข|ถึงโซนกรอบ) → (LONG|SHORT)/);
    if (mB) { stats.headEnter++; const T = mB[2] === 'LONG' ? 1 : -1; if (!R.plans.some(p => p.T === T && p.vk === 'go')) V.push(`${at} B headline "${mB[0]}" but no ${mB[2]} card is go (${R.plans.map(p => p.slot + ':' + p.vk).join(',')})`); }
    // C) a card is go (bot sends loud alert) but headline says don't enter for that side
    for (const p of R.plans.filter(p => p.vk === 'go')) { stats.go++; if (/ไม่เข้า|ไม่ทัน/.test(head) && !/ครบเงื่อนไข|ถึงโซน|ถือ/.test(head)) V.push(`${at} C card ไม้${p.slot} go (bot alerts) but headline "${head.slice(0, 70)}"`); }
    // D) a ไม้ก่อนหน้า row says ยังเข้าทัน while the same ไม้ card of that side says no/off
    for (const g of R.prev.filter(g => g.bc === 'ok')) { stats.lateOk++; const c = card(+g.k || 2); if (c && c.T === g.T && ['no', 'off'].includes(c.vk)) V.push(`${at} D row ${g.key} ยังเข้าทัน but card ไม้${g.k} = ${c.vk}`); if (!shownLate.has(g.key)) shownLate.set(g.key, NOW); }
    // E) a row once shown as ยังเข้าทัน must not vanish (within 3 days) — still in the list or saved
    for (const [k, t0] of shownLate) if (NOW - t0 < 2.5 * 864e5 && !R.prev.some(g => g.key === k) && !R.store.includes(k)) { V.push(`${at} E row ${k} (ยังเข้าทัน at ${mel(t0)}) vanished`); shownLate.delete(k); }
    if (process.env.VERBOSE) console.log(at, R.px, '|', head.slice(0, 80), '|', R.plans.map(p => p.slot + (p.T > 0 ? 'L' : 'S') + ':' + p.vk).join(' '), '|', R.prev.map(g => g.key + ':' + g.b).join(' '));
  }
  await ctx.close();
  summary[name] = { ...stats, violations: V.length };
  console.log(`\n===== ${name}: ${stats.steps} time points ${mel(START)} → ${mel(Math.min(END, last15))} (Melbourne) · violations ${V.length}`);
  for (const v of V) console.log('  ' + v);
}
await browser.close();
console.log('\nSUMMARY', JSON.stringify(summary));
