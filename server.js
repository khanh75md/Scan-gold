const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK;
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(process.cwd(), 'public')));

let quotaState = { date: new Date().toDateString(), used: 0, max: 100 };

function getTimeFullVN() {
    const now = new Date();
    return now.toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }) + ' · ' + now.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

// --- CẤU HÌNH TỰ ĐỘNG XÓA TIN NHẮN DISCORD QUA UPSTASH REDIS ---
async function redisCmd(args) {
    if (!REDIS_URL || !REDIS_TOKEN) return null;
    try {
        const res = await axios.post(REDIS_URL, args, {
            headers: { Authorization: 'Bearer ' + REDIS_TOKEN },
            timeout: 4000
        });
        return res.data.result;
    } catch (e) {
        return null;
    }
}

async function cleanOldDiscordMessages() {
    if (!DISCORD_WEBHOOK || DISCORD_WEBHOOK.indexOf('http') !== 0 || !REDIS_URL || !REDIS_TOKEN) return;
    const list = await redisCmd(['LRANGE', 'discord_del_queue', '0', '-1']);
    if (!Array.isArray(list) || list.length === 0) return;

    const now = Date.now();
    for (const raw of list) {
        try {
            const item = JSON.parse(raw);
            if (now >= item.deleteAt) {
                await axios.delete(DISCORD_WEBHOOK + '/messages/' + item.messageId, { timeout: 4000 })
                    .catch(err => {
                        if (!err.response || err.response.status !== 404) throw err;
                    });
                await redisCmd(['LREM', 'discord_del_queue', '1', raw]);
            }
        } catch (e) {
            // Bỏ qua nếu lỗi mạng tạm thời, lần gọi API sau sẽ thử xóa lại
        }
    }
}
// ----------------------------------------------------------------

async function sendDiscordAlert(data, isCron) {
    try {
        if (!DISCORD_WEBHOOK || DISCORD_WEBHOOK.indexOf('http') !== 0) return { sent: false, reason: 'Chưa gắn link Webhook Discord' };
        if (data.isWait) return { sent: false, reason: 'Thị trường đang CHỜ' };
        if (isCron && data.confidence < 58) return { sent: false, reason: 'Độ tin cậy dưới 58%' };

        await cleanOldDiscordMessages();

        const now = Date.now();
        // Tự động tính khoảng cách khóa vùng giá theo 1.4x ATR M15 (Sàn 4.0 giá - Trần 15.0 giá)
        const rawStep = data.atr15 ? (data.atr15 * 1.4) : 6.0;
        const minStep = +Math.max(4.0, Math.min(rawStep, 15.0)).toFixed(2);

        const whInfo = await axios.get(DISCORD_WEBHOOK, { timeout: 4000 }).catch(function() { return null; });
        if (whInfo && whInfo.data && typeof whInfo.data.name === 'string' && whInfo.data.name.indexOf('SG|') === 0) {
            const parts = whInfo.data.name.split('|');
            const prevAct = parts.at(1), prevPr = parseFloat(parts.at(2)) || 0, prevTm = parseInt(parts.at(3)) || 0;
            const priceDiff = Math.abs(data.price - prevPr);
            if (prevAct === data.action && priceDiff < minStep && (now - prevTm) < 2 * 60 * 60 * 1000) {
                return { sent: false, reason: 'Đã khóa vùng giá (' + prevPr + '), giá chưa đi xa (' + priceDiff.toFixed(2) + ' < ' + minStep + ' [1.4 ATR])' };
            }
        }

        const isBuy = data.action === 'MUA';
        const msg = (isBuy ? '🟢 **TÍN HIỆU MUA: ' : '🔴 **TÍN HIỆU BÁN: ') + data.symbol + '** (' + data.confidence + '%)\n• **Nguồn:** ' + data.source + '\n• **Entry:** ' + data.levels.entryLow + ' – ' + data.levels.entryHigh + '\n• **SL:** ' + data.levels.sl + ' | **R:R:** ' + data.levels.rr + '\n• **TP:** `' + data.levels.tp1 + '` · `' + data.levels.tp2 + '` · `' + data.levels.tp3 + '`\n• **Nhận định:** ' + data.reasons.at(1) + '\n• **Vĩ mô & VWAP:** ' + data.reasons.at(2) + '\n• **Chiến lược TP:** ' + data.reasons.at(-1) + '\n⏰ *Báo lúc ' + data.time + '*';

        const postRes = await axios.post(DISCORD_WEBHOOK + '?wait=true', { username: 'Spidey Bot', content: msg });
        if (postRes && postRes.data && postRes.data.id) {
            const record = JSON.stringify({ messageId: postRes.data.id, deleteAt: now + ONE_DAY_MS });
            await redisCmd(['RPUSH', 'discord_del_queue', record]);
        }

        await axios.patch(DISCORD_WEBHOOK, { name: 'SG|' + data.action + '|' + data.price + '|' + now }).catch(function() { return null; });
        return { sent: true, minStepUsed: minStep };
    } catch (e) { return { sent: false, reason: e.message }; }
}

function getSessionInfoVN(isR) {
    const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const t = d.getHours() + d.getMinutes() / 60, p = isR ? '[R-PRO] ' : '';
    if (t >= 4 && t < 6.5) return { name: 'GIAO PHIÊN', atrMult: 1.25, tpMult: 0.85, note: p + 'GIAO PHIÊN (04:00-06:30): Spread XM giãn rộng, hạn chế vào lệnh.' };
    if (t >= 6.5 && t < 14) return { name: 'PHIÊN Á', atrMult: 0.95, tpMult: 0.85, note: p + 'PHIÊN Á (06:30-14:00): Biên độ hẹp, lọc chặt ADX >= 26 (trừ Breakout) & ưu tiên chốt TP1.' };
    if (t >= 14 && t < 19.5) return { name: 'PHIÊN ÂU', atrMult: 1.05, tpMult: 1.05, note: p + 'PHIÊN ÂU (14:00-19:30): Thanh khoản tốt, Vàng chạy mượt.' };
    if (t >= 19.5 && t <= 23.5) return { name: 'PHIÊN MỸ', atrMult: 1.3, tpMult: 1.25, note: p + 'PHIÊN MỸ (19:30-23:30): Sóng cực mạnh, nới SL chống quét.' };
    return { name: 'CUỐI PHIÊN MỸ', atrMult: 0.9, tpMult: 0.9, note: p + 'CUỐI PHIÊN MỸ (23:30-04:00): Thanh khoản giảm dần, ưu tiên chốt lời.' };
}

async function fetchDXYTrend() {
    try {
        const hdr = { 'User-Agent': 'Mozilla/5.0', 'Cache-Control': 'no-cache' };
        const yUrl = new URL('https://' + 'query1,finance,yahoo,com'.split(',').join('.') + '/' + 'v8,finance,chart,DX-Y.NYB'.split(',').join('/'));
        yUrl.searchParams.set('interval', '1h'); yUrl.searchParams.set('range', '1mo'); yUrl.searchParams.set('_t', Date.now());
        const r = await axios.get(yUrl.toString(), { timeout: 4500, headers: hdr });
        const cl = r.data.chart.result.at(0).indicators.quote.at(0).close.filter(function(x) { return x !== null; });
        if (cl.length < 55) return null;
        return ema(cl, 20) > ema(cl, 50) ? 'UP' : 'DOWN';
    } catch (e) { return null; }
}

async function fetchGoldCandles(tf, limit) {
    const hdr = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Cache-Control': 'no-cache' };
    const iv = tf === 'M5' ? '5m' : (tf === 'M15' ? '15m' : '1h');
    const rg = tf === 'M5' ? '5d' : (tf === 'M15' ? '1mo' : (tf === 'H4' ? '3mo' : '2mo'));

    const yUrl = new URL('https://' + 'query1,finance,yahoo,com'.split(',').join('.') + '/' + 'v8,finance,chart,GC=F'.split(',').join('/'));
    yUrl.searchParams.set('interval', iv); yUrl.searchParams.set('range', rg); yUrl.searchParams.set('_t', Date.now());

    const sUrl = new URL('https://' + 'forex-data-feed,swissquote,com'.split(',').join('.') + '/' + 'public-quotes,bboquotes,instrument,XAU,USD'.split(',').join('/'));
    sUrl.searchParams.set('_t', Date.now());

    const res = await Promise.all([
        axios.get(yUrl.toString(), { timeout: 6000, headers: hdr }).catch(function() { return null; }),
        axios.get(sUrl.toString(), { timeout: 5000, headers: hdr }).catch(function() { return null; })
    ]);

    const r1 = res.at(1);
    const bid = (r1 && Array.isArray(r1.data) && r1.data.length > 0 && r1.data.at(0).spreadProfilePrices) ? parseFloat(r1.data.at(0).spreadProfilePrices.at(0).bid) : null;
    const r0 = res.at(0);
    const chartRes = (r0 && r0.data && r0.data.chart && Array.isArray(r0.data.chart.result)) ? r0.data.chart.result.at(0) : null;
    const q = (chartRes && chartRes.indicators && Array.isArray(chartRes.indicators.quote)) ? chartRes.indicators.quote.at(0) : null;

    if (q && Array.isArray(q.close) && q.close.length > 0) {
        const fut = chartRes.meta ? chartRes.meta.regularMarketPrice : null;
        const off = (bid && fut) ? (bid - fut) : 0;
        let c = new Array();
        for (let i = 0; i < q.close.length; i++) {
            if (q.close.at(i) !== null && q.high.at(i) !== null && q.low.at(i) !== null) {
                c.push({
                    open: (q.open && q.open.at(i) !== null ? q.open.at(i) : q.close.at(i)) + off,
                    high: q.high.at(i) + off,
                    low: q.low.at(i) + off,
                    close: q.close.at(i) + off,
                    vol: (q.volume && q.volume.at(i) !== null ? q.volume.at(i) : 0)
                });
            }
        }
        if (tf === 'H4') {
            const h4 = new Array();
            for (let j = 0; j < c.length; j += 4) {
                const ch = c.slice(j, j + 4);
                h4.push({
                    open: ch.at(0).open,
                    high: Math.max.apply(null, ch.map(function(x) { return x.high; })),
                    low: Math.min.apply(null, ch.map(function(x) { return x.low; })),
                    close: ch.at(-1).close,
                    vol: ch.reduce(function(a, b) { return a + (b.vol || 0); }, 0)
                });
            }
            c = h4;
        }
        if (c.length > 0) {
            if (bid) c.at(-1).close = bid;
            return c.slice(-limit);
        }
    }

    const tp = tf === 'M5' ? '5min' : (tf === 'H1' ? '1hour' : (tf === 'H4' ? '4hour' : '15min'));
    const u = new URL('https://' + 'api,kucoin,com'.split(',').join('.') + '/' + 'api,v1,market,candles'.split(',').join('/'));
    u.searchParams.set('type', tp); u.searchParams.set('symbol', 'PAXG-USDT');
    const r = await axios.get(u.toString(), { timeout: 6000 });
    const list = (r.data && Array.isArray(r.data.data)) ? r.data.data : new Array();
    const fb = list.slice(0, limit).reverse().map(function(x) {
        return { open: parseFloat(x.at(1)), high: parseFloat(x.at(3)), low: parseFloat(x.at(4)), close: parseFloat(x.at(2)), vol: parseFloat(x.at(5) || 0) };
    });
    if (fb.length > 0 && bid) {
        const off = bid - fb.at(-1).close;
        return fb.map(function(x) { return { open: x.open + off, high: x.high + off, low: x.low + off, close: x.close + off, vol: x.vol }; });
    }
    if (fb.length === 0) throw new Error('Nguồn dữ liệu XAUUSD đang tạm bảo trì');
    return fb;
}

function emaArr(p, n) { const out = new Array(); if (!p || p.length === 0) return out; const k = 2 / (n + 1); out.push(p.at(0)); for (let i = 1; i < p.length; i++) out.push(p.at(i) * k + out.at(-1) * (1 - k)); return out; }
function ema(p, n) { const a = emaArr(p, n); return a.length > 0 ? a.at(-1) : 0; }
function calcVWAP(c) { if (!c || c.length < 10) return 0; const sub = c.slice(-48); let pv = 0, tv = 0; for (let i = 0; i < sub.length; i++) { const tp = (sub.at(i).high + sub.at(i).low + sub.at(i).close) / 3, v = sub.at(i).vol || 1; pv += tp * v; tv += v; } return tv > 0 ? (pv / tv) : sub.at(-1).close; }
function macdHist(p) { if (!p || p.length < 35) return { hist: 0, growing: true }; const e12 = emaArr(p, 12), e26 = emaArr(p, 26), l = new Array(); for (let i = 0; i < p.length; i++) l.push(e12.at(i) - e26.at(i)); const s = emaArr(l, 9), h1 = l.at(-1) - s.at(-1), h2 = l.at(-2) - s.at(-2); return { hist: h1, growing: Math.abs(h1) >= Math.abs(h2) }; }
function checkWhale(c, isBuy) { if (!c || c.length < 22) return false; const r = c.slice(-22, -1), avg = r.reduce(function(a, b) { return a + (b.vol || 0); }, 0) / r.length, last = c.at(-2), cur = c.at(-1); return (avg > 0 && last.vol > avg * 1.35 && (isBuy ? last.close > last.open : last.close < last.open)) || (avg > 0 && cur.vol > avg * 1.25 && (isBuy ? cur.close > cur.open : cur.close < cur.open)); }
function checkDow(c, isBuy) { if (!c || c.length < 16) return true; const p1 = c.slice(-16, -8), p2 = c.slice(-8), h1 = Math.max.apply(null, p1.map(function(x) { return x.high; })), l1 = Math.min.apply(null, p1.map(function(x) { return x.low; })), h2 = Math.max.apply(null, p2.map(function(x) { return x.high; })), l2 = Math.min.apply(null, p2.map(function(x) { return x.low; })); return isBuy ? (h2 >= h1 && l2 >= l1) : (h2 <= h1 && l2 <= l1); }
function detectPattern(c, isBuy) { if (!c || c.length < 3) return ''; const last = c.at(-2), prev = c.at(-3), body = Math.abs(last.close - last.open) || 0.0001, uw = last.high - Math.max(last.open, last.close), lw = Math.min(last.open, last.close) - last.low; if (isBuy && lw > body * 1.6 && uw < body * 0.8) return 'Pinbar rút chân tăng M5'; if (!isBuy && uw > body * 1.6 && lw < body * 0.8) return 'Pinbar rút râu giảm M5'; if (isBuy && last.close > last.open && prev.close < prev.open && last.close > prev.open) return 'Nến nhấn chìm tăng'; if (!isBuy && last.close < last.open && prev.close > prev.open && last.close < prev.open) return 'Nến nhấn chìm giảm'; return ''; }
function rsi(p, n) { n = n || 14; if (!p || p.length <= n) return 50; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = p.at(i) - p.at(i - 1); if (d >= 0) g += d; else l -= d; } g /= n; l /= n; for (let i = n + 1; i < p.length; i++) { const d = p.at(i) - p.at(i - 1); g = (g * (n - 1) + (d > 0 ? d : 0)) / n; l = (l * (n - 1) + (d < 0 ? -d : 0)) / n; } return l === 0 ? 100 : Math.round(100 - (100 / (1 + g / l))); }
function atr(c, n) { n = n || 14; if (!c || c.length <= n) return 0; let s = 0; for (let i = c.length - n; i < c.length; i++) { const cur = c.at(i), prev = c.at(i - 1); s += Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)); } return s / n; }
function adx(c, n) { n = n || 14; if (!c || c.length < n * 2) return 22; let pDM = 0, mDM = 0, tr = 0; for (let i = c.length - n; i < c.length; i++) { const cur = c.at(i), prev = c.at(i - 1), up = cur.high - prev.high, dn = prev.low - cur.low; pDM += (up > dn && up > 0) ? up : 0; mDM += (dn > up && dn > 0) ? dn : 0; tr += Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)); } if (tr === 0) return 20; const pDI = (pDM / tr) * 100, mDI = (mDM / tr) * 100; return Math.round((Math.abs(pDI - mDI) / (pDI + mDI || 1)) * 100); }

async function runAnalysis(isR) {
    const all = await Promise.all([
        fetchGoldCandles('M5', 150),
        fetchGoldCandles('M15', 220),
        fetchGoldCandles('H1', 220),
        fetchGoldCandles('H4', 80),
        fetchDXYTrend()
    ]);
    const m5 = all.at(0), m15 = all.at(1), h1 = all.at(2), h4 = all.at(3), dxyDir = all.at(4);
    const c5 = m5.map(function(x) { return x.close; }), c15 = m15.map(function(x) { return x.close; }), c1h = h1.map(function(x) { return x.close; }), c4h = h4.map(function(x) { return x.close; });

    const pr = c5.at(-1), session = getSessionInfoVN(isR);
    const ema20_15 = ema(c15, 20), ema50_15 = ema(c15, 50);
    const up5 = ema(c5, 20) > ema(c5, 50) && pr >= ema(c5, 50);
    const up15 = ema20_15 > ema50_15;
    const up1h = ema(c1h, 20) > ema(c1h, 50);
    const up4h = pr > ema(c4h, 20);
    const ema200_15 = ema(c15, 200), ema200_1h = ema(c1h, 200);
    const above200_15 = pr > ema200_15, above200_1h = pr > ema200_1h;
    const mc15 = macdHist(c15), rVal5 = rsi(c5, 14), rVal15 = rsi(c15, 14), adxVal15 = adx(m15, 14), a15 = atr(m15, 14) || pr * 0.002;

    // 1. Tính toán nến M15 & Phát hiện cú sập/bật đảo chiều sớm (Early Flip)
    const lastM15 = m15.at(-1), prevM15 = m15.at(-2);
    const bodies15 = m15.slice(-12, -2).map(function(x) { return Math.abs(x.close - x.open); });
    const avgBody15 = bodies15.reduce(function(a, b) { return a + b; }, 0) / (bodies15.length || 1);
    const b1 = Math.abs(lastM15.close - lastM15.open), b2 = Math.abs(prevM15.close - prevM15.open);

    const earlySellFlip = up15 && (pr < ema20_15) && (lastM15.close < lastM15.open) && (b1 > avgBody15 * 1.6) && checkWhale(m15, false);
    const earlyBuyFlip  = !up15 && (pr > ema20_15) && (lastM15.close > lastM15.open) && (b1 > avgBody15 * 1.6) && checkWhale(m15, true);
    const isEarlyFlip   = earlySellFlip || earlyBuyFlip;

    // 2. Xác định chiều giao dịch linh hoạt (Ưu tiên đảo chiều sớm nếu cá mập xả/gom mạnh)
    const isBuy = earlySellFlip ? false : (earlyBuyFlip ? true : up15);

    const ok200 = (isBuy === above200_15) && (isBuy === above200_1h);
    const okMacd = isBuy ? mc15.hist > 0 : mc15.hist < 0;
    const whale15 = checkWhale(m15, isBuy), whale60 = checkWhale(h1, isBuy), dowOk = checkDow(m15, isBuy), pat = detectPattern(m5, isBuy);

    const vwapVal = calcVWAP(m15), okVwap = isBuy ? (pr >= vwapVal) : (pr <= vwapVal);
    const okDxy = !dxyDir ? true : (isBuy ? dxyDir === 'DOWN' : dxyDir === 'UP');
    const h24 = h1.slice(-24), hi24 = Math.max.apply(null, h24.map(function(x) { return x.high; })), lo24 = Math.min.apply(null, h24.map(function(x) { return x.low; }));
    const nearPool = isBuy ? ((hi24 - pr) < a15 * 1.2) : ((pr - lo24) < a15 * 1.2);

    const candleOk = isBuy ? (lastM15.close > lastM15.open || prevM15.close > prevM15.open) : (lastM15.close < lastM15.open || prevM15.close < prevM15.open);
    const isBreakout = (b1 > avgBody15 * 1.75 && (isBuy ? lastM15.close > lastM15.open : lastM15.close < lastM15.open)) || (b2 > avgBody15 * 1.75 && (isBuy ? prevM15.close > prevM15.open : prevM15.close < prevM15.open));
    const hasShelf = isBuy ? (lastM15.low >= prevM15.low && (lastM15.close - lastM15.low) > b1 * 0.5) : (lastM15.high <= prevM15.high && (lastM15.high - lastM15.close) > b1 * 0.5);

    const minAdx = (session.name === 'PHIÊN Á' && !isBreakout) ? 26 : 20;
    const isSideway = adxVal15 < minAdx && !isBreakout;

    // 3. Kích hoạt chân sóng cá mập (Bắt nhịp như vùng 3521 hoặc sập ngược từ đỉnh)
    const isFreshBreakout = (isBreakout || isEarlyFlip) && Math.abs(pr - ema20_15) <= a15 * 1.6;
    const isHealthyRsi = isBuy ? (rVal15 >= 52 && rVal15 <= 69) : (rVal15 <= 48 && rVal15 >= 31);
    const earlyWhaleIgnition = isFreshBreakout && whale15 && okVwap && isHealthyRsi && (up5 === isBuy) && candleOk;

    // Phương pháp 1.5 ATR hỗ trợ bắt sóng hồi khi chưa vượt EMA200
    const distTo200 = Math.abs(ema200_15 - pr);
    const hasRoomTo200 = distTo200 >= a15 * 1.5;
    const h1Aligned = (isBuy === up1h) || ((isBreakout || isEarlyFlip) && (isBuy ? pr > ema(c1h, 20) : pr < ema(c1h, 20))) || earlyWhaleIgnition;
    const counterTrendOk = (isBreakout || isEarlyFlip) && dowOk && hasRoomTo200 && (up5 === isBuy) && h1Aligned && adxVal15 >= 24;

    const smart200 = ok200 || ((isBreakout || isEarlyFlip) && (isBuy === above200_15)) || counterTrendOk || earlyWhaleIgnition;
    const coreTrendOk = h1Aligned && smart200 && candleOk;
    const isOver = isBuy ? (rVal5 >= 74 || rVal15 >= 76) : (rVal5 <= 26 || rVal15 <= 24);
    const isWait = isR && ((isSideway && !earlyWhaleIgnition) || !coreTrendOk || session.name === 'GIAO PHIÊN');

    const isCounter200 = (counterTrendOk || earlyWhaleIgnition) && !(isBuy === above200_15);
    const conf = Math.max(40, Math.min((isR ? 48 : 52) + (coreTrendOk ? 14 : -6) + (isBreakout ? 8 : 0) + (earlyWhaleIgnition ? 7 : 0) + (hasShelf ? 5 : 0) + (okDxy && dxyDir ? 6 : (dxyDir ? -5 : 0)) + (okVwap ? 4 : -3) + (nearPool ? -4 : 2) + (up5 === isBuy ? 5 : 0) + (dowOk ? 5 : -3) + (whale15 ? 4 : 0) + (whale60 ? 4 : 0) + (okMacd ? 4 : -3) + (pat ? 4 : 0) + (isBuy === up4h ? 4 : 0) + (isSideway && !earlyWhaleIgnition ? -12 : 4) + (isOver ? -4 : 0) + (isCounter200 ? -4 : 0), 96));

    const isStretched = Math.abs(pr - ema20_15) > a15 * 1.8 && !hasShelf;
    const dec = 2;
    const baseAtr = a15 * 0.72 * session.atrMult;
    const pull = (isOver || isStretched || up5 !== isBuy) ? 0.85 : 0.35;
    const anchor = hasShelf ? (isBuy ? lastM15.low + baseAtr * 0.2 : lastM15.high - baseAtr * 0.2) : (isStretched ? ((pr + ema20_15) / 2) : pr);

    const e1 = +(isBuy ? anchor - baseAtr * pull : anchor - baseAtr * 0.12).toFixed(dec);
    const e2 = +(isBuy ? anchor + baseAtr * 0.12 : anchor + baseAtr * pull).toFixed(dec);
    const mid = (e1 + e2) / 2;

    const sl = +(isBuy ? e1 - baseAtr * 2.2 : e2 + baseAtr * 2.2).toFixed(dec);
    const risk = Math.abs(mid - sl);

    let rawT1 = isBuy ? mid + risk * 1.1 * session.tpMult : mid - risk * 1.1 * session.tpMult;
    if (isCounter200) {
        const safeCap = isBuy ? (ema200_15 - a15 * 0.2) : (ema200_15 + a15 * 0.2);
        if (isBuy && rawT1 > safeCap && safeCap > mid + risk * 0.5) rawT1 = safeCap;
        if (!isBuy && rawT1 < safeCap && safeCap < mid - risk * 0.5) rawT1 = safeCap;
    }

    const t1 = +rawT1.toFixed(dec);
    const t2 = +(isBuy ? mid + risk * 1.8 * session.tpMult : mid - risk * 1.8 * session.tpMult).toFixed(dec);
    const t3 = +(isBuy ? mid + risk * 2.6 * session.tpMult : mid - risk * 2.6 * session.tpMult).toFixed(dec);
    const rr = risk > 0 ? (Math.abs(t2 - mid) / risk).toFixed(1) : '1.8';
    const okH4 = (isBuy && up4h) || (!isBuy && !up4h);
    const strongMomentum = okMacd && mc15.growing && adxVal15 >= 25 && (up5 === isBuy) && h1Aligned;

    const statusNote = (isSideway && !earlyWhaleIgnition)
        ? 'CẢNH BÁO SIDEWAY (ADX M15: ' + adxVal15 + ' < ' + minAdx + '): Biên độ yếu, dễ quét 2 đầu — CHỜ.'
        : (!smart200
            ? 'CẢNH BÁO EMA 200: Giá ngược xu hướng lớn EMA200 & chưa đủ dư địa 1.5 ATR.'
            : (!candleOk
                ? 'CHỜ NẾN XÁC NHẬN M15: Giá đang hồi ngược chiều lệnh — không vào đuổi.'
                : (!h1Aligned
                    ? 'CHỜ ĐỒNG THUẬN M15-H1: Sóng trung hạn chưa cùng chiều.'
                    : (earlyWhaleIgnition
                        ? (isEarlyFlip ? 'ĐẢO CHIỀU CÁ MẬP SỚM (Phá EMA20 M15 + Volume đột biến + VWAP): Kích hoạt chiều ' : 'KÍCH HOẠT CHÂN SÓNG CÁ MẬP (Breakout + VWAP + RSI ' + rVal15 + '): Bắt sớm đầu sóng chiều ') + (isBuy ? 'MUA.' : 'BÁN.')
                        : (isCounter200
                            ? 'SÓNG HỒI 1.5 ATR DƯỚI EMA200 (Cách EMA200: ' + distTo200.toFixed(1) + ' giá): Đủ dư địa ăn TP1 trước cản chiều ' + (isBuy ? 'MUA.' : 'BÁN.')
                            : (isStretched
                                ? 'XÁC NHẬN R-PRO (Đã lùi Entry sát EMA20 chống đuổi giá): Chiều ' + (isBuy ? 'MUA.' : 'BÁN.')
                                : 'XÁC NHẬN FULL GIÁP (ADX ' + adxVal15 + ' + Nến M15 + EMA200): Đủ điều kiện chiều ' + (isBuy ? 'MUA.' : 'BÁN.')))))));

    const macroNote = 'DXY H1: ' + (!dxyDir ? 'Ổn định' : (okDxy ? 'THUẬN CHIỀU (' + dxyDir + ')' : 'NGƯỢC CHIỀU (' + dxyDir + ')')) + ' | VWAP: ' + (okVwap ? 'ĐẠT' : 'LỆCH') + ' | Thanh khoản 24h: ' + (nearPool ? 'SÁT ĐỈNH/ĐÁY (Cẩn trọng quét râu).' : 'Thông thoáng.');

    let tpStrategyTip = '';
    if (isCounter200) {
        tpStrategyTip = strongMomentum
            ? 'DƯỚI EMA200 NHƯNG XUNG LƯỢNG MẠNH: Chốt chắc TP1 (' + t1 + ') trước EMA200 (' + ema200_15.toFixed(2) + '); nếu nến M15 phá vỡ & đóng cửa vượt EMA200 thì dời SL hòa vốn gồng tiếp TP2 (' + t2 + ') – TP3 (' + t3 + ').'
            : 'ĐÁNH HỒI DƯỚI EMA200: Ưu tiên chốt gọn tại TP1 (' + t1 + ') ngay dưới cản EMA200 (' + ema200_15.toFixed(2) + ').';
    } else if (okH4 || strongMomentum) {
        tpStrategyTip = 'XU HƯỚNG THUẬN CHIỀU MẠNH (H4 ' + (okH4 ? 'THUẬN' : 'ĐANG ĐẢO') + ' + MACD TĂNG TỐC): Gợi ý gồng TP2 (' + t2 + ') – TP3 (' + t3 + '), dời SL về hòa vốn sau khi khớp TP1 (' + t1 + ').';
    } else {
        tpStrategyTip = 'NGƯỢC SÓNG H4 (Đánh hồi trung hạn): Gợi ý chốt chắc tại TP1 (' + t1 + '), chỉ gồng TP2 (' + t2 + ') khi đã kéo SL hòa vốn.';
    }

    const reasonArr = [
        session.note,
        statusNote,
        macroNote,
        'Cá mập 15p: ' + (whale15 ? 'CÓ DÒNG TIỀN' : 'Bình thường') + ' | Cá mập 60p: ' + (whale60 ? 'CÓ DÒNG TIỀN' : 'Bình thường') + ' | Dow M15: ' + (dowOk ? 'ĐẠT' : 'LỆCH') + '.',
        'EMA200 M15: ' + ema200_15.toFixed(2) + ' (' + (smart200 ? 'ĐẠT' : 'CẢN') + ') | MACD M15: ' + (okMacd ? (mc15.growing ? 'TĂNG TỐC' : 'GIẢM TỐC') : 'LỆCH PHA') + (pat ? ' | Nến: ' + pat + '.' : '.'),
        'EMA Đa khung: M5 ' + (up5 ? 'TĂNG' : 'GIẢM') + ' (RSI ' + rVal5 + ') | M15 ' + (up15 ? 'TĂNG' : 'GIẢM') + ' (RSI ' + rVal15 + ') | H1 ' + (up1h ? 'TĂNG' : 'GIẢM') + ' | ' + tpStrategyTip
    ];

        return {
        symbol: 'XAUUSD',
        action: isWait ? 'CHỜ' : (isBuy ? 'MUA' : 'BÁN'),
        trendDir: isBuy ? 'MUA' : 'BÁN',
        isWait: isWait,
        source: isR ? 'PHIÊN BẢN R • FULL SNIPER' : 'RADAR + SNIPER PRO',
        time: getTimeFullVN(),
        price: pr,
        atr15: +a15.toFixed(2),
        decimals: dec,
        confidence: conf,
        levels: { entryLow: e1, entryHigh: e2, sl: sl, tp1: t1, tp2: t2, tp3: t3, rr: '1 : ' + rr },
        reasons: reasonArr,
        quota: quotaState
    };
}

// Hàm kiểm tra giờ nghỉ cuối tuần thị trường Vàng/Forex (05:00 sáng T7 -> 05:00 sáng T2 giờ VN)
function isForexWeekendClosed() {
    const now = new Date();
    const utcDay = now.getUTCDay();   // 0 = Chủ Nhật, 5 = Thứ 6, 6 = Thứ 7
    const utcHour = now.getUTCHours();

    return (
        (utcDay === 5 && utcHour >= 22) || // Sau 22:00 UTC Thứ 6 (05:00 sáng T7 giờ VN)
        (utcDay === 6) ||                  // Cả ngày Thứ 7
        (utcDay === 0 && utcHour < 22)     // Trước 22:00 UTC Chủ Nhật (05:00 sáng T2 giờ VN)
    );
}

async function processAnalyze(req, res, forceR) {
    if (isForexWeekendClosed()) {
        return res.status(200).json({
            status: 'WEEKEND_CLOSED',
            action: 'CHỜ',
            strategy: 'THỊ TRƯỜNG NGHỈ CUỐI TUẦN',
            time: getTimeFullVN(),
            price: 0,
            confidence: 0,
            levels: {
                entryLow: 0,
                entryHigh: 0,
                sl: 0,
                tp1: 0,
                tp2: 0,
                tp3: 0,
                rr: '0 : 0'
            },
            summary: 'Thị trường Vàng/Forex đóng cửa cuối tuần (05:00 T7 – 05:00 T2 giờ VN). Hệ thống tạm ngưng quét dữ liệu để tiết kiệm băng thông.',
            reasons: [
                'Thị trường nghỉ giao dịch cuối tuần (Thứ 7 & Chủ Nhật).',
                'Tự động mở lại vào 05:00 sáng Thứ 2 (giờ VN).'
            ],
            cancelCondition: '—'
        });
    }

    const isR = forceR || (req.body && req.body.mode === 'R');
    try {
        const result = await runAnalysis(isR);
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: 'Lỗi API: ' + e.message });
    }
}

app.get('/', function(req, res) { res.sendFile(path.join(process.cwd(), 'public', 'index.html')); });
app.post('/api/analyze', function(req, res) { return processAnalyze(req, res, false); });
app.post('/api/r-analyze', function(req, res) { return processAnalyze(req, res, true); });

app.get('/api/cron', async function(req, res) {
    if (isForexWeekendClosed()) {
        return res.status(200).json({
            ok: true,
            skipped: true,
            reason: 'WEEKEND_CLOSED (05:00 T7 - 05:00 T2 giờ VN)'
        });
    }

    try {
        const result = await runAnalysis(true);
        const dRes = await sendDiscordAlert(result, true);
        res.json({ ok: true, symbol: 'XAUUSD', action: result.action, confidence: result.confidence, discord: dRes, time: result.time });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/test-discord', async function(req, res) {
    try {
        if (!DISCORD_WEBHOOK || DISCORD_WEBHOOK.indexOf('http') !== 0) return res.json({ ok: false, error: 'Chưa gắn link Webhook Discord!' });
        await axios.post(DISCORD_WEBHOOK, { content: '✅ **Kết nối thành công từ Scan-gold!** Lúc ' + getTimeFullVN() });
        res.json({ ok: true, message: 'Đã gửi tin nhắn test về Discord!' });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

if (require.main === module) app.listen(PORT);
module.exports = app;
