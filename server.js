const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK || 'DÁN_LINK_WEBHOOK_DISCORD_CỦA_BẠN_VÀO_ĐÂY';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(process.cwd(), 'public')));

let quotaState = { date: new Date().toDateString(), used: 0, max: 100 };
let lastSentMap = {};

async function sendDiscordAlert(data, isCron) {
    if (!DISCORD_WEBHOOK || DISCORD_WEBHOOK.indexOf('http') !== 0 || data.isWait) return;
    if (isCron && data.confidence < 65) return;

    const key = data.symbol + '_' + data.action;
    const now = Date.now();
    if (lastSentMap[key] && (now - lastSentMap[key]) < 30 * 60 * 1000) return;
    lastSentMap[key] = now;

    const isBuy = data.action === 'MUA';
    const f1 = { name: '🎯 Vùng vào (Entry)', value: data.levels.entryLow + ' – ' + data.levels.entryHigh, inline: true };
    const f2 = { name: '🛑 Cắt lỗ (SL)', value: String(data.levels.sl), inline: true };
    const f3 = { name: '📊 R:R (TP2)', value: data.levels.rr, inline: true };
    const f4 = { name: '💰 TP1', value: String(data.levels.tp1), inline: true };
    const f5 = { name: '💰 TP2', value: String(data.levels.tp2), inline: true };
    const f6 = { name: '💰 TP3', value: String(data.levels.tp3), inline: true };
    const fields = new Array();
    fields.push(f1); fields.push(f2); fields.push(f3); fields.push(f4); fields.push(f5); fields.push(f6);

    const embed = {
        title: (isBuy ? '🟢 TÍN HIỆU MUA: ' : '🔴 TÍN HIỆU BÁN: ') + data.symbol,
        color: isBuy ? 3066993 : 15158332,
        description: '**Nguồn:** ' + data.source + ' · **Tin cậy:** ' + data.confidence + '%\n' + data.reasons.at(1),
        fields: fields,
        footer: { text: 'Scan-gold • Lúc ' + data.time }
    };
    const payload = { embeds: new Array() };
    payload.embeds.push(embed);
    await axios.post(DISCORD_WEBHOOK, payload).catch(function() { return null; });
}

function getSessionInfoVN(isR) {
    const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const t = d.getHours() + d.getMinutes() / 60, p = isR ? '[R-PRO] ' : '';
    if (t >= 4 && t < 6.5) return { name: 'GIAO PHIÊN', atrMult: 1.25, tpMult: 0.85, note: p + 'GIAO PHIÊN (04:00-06:30): Spread XM giãn rộng, hạn chế vào lệnh.' };
    if (t >= 6.5 && t < 14) return { name: 'PHIÊN Á', atrMult: 0.85, tpMult: 0.85, note: p + 'PHIÊN Á (06:30-14:00): Biên độ hẹp, ưu tiên chốt nhanh TP1.' };
    if (t >= 14 && t < 19.5) return { name: 'PHIÊN ÂU', atrMult: 1.05, tpMult: 1.05, note: p + 'PHIÊN ÂU (14:00-19:30): Thanh khoản tốt (EUR/USD & Vàng chạy mượt).' };
    if (t >= 19.5 && t <= 23.5) return { name: 'PHIÊN MỸ', atrMult: 1.3, tpMult: 1.25, note: p + 'PHIÊN MỸ (19:30-23:30): Sóng cực mạnh (Vàng & Dầu biến động lớn, nới SL chống quét).' };
    return { name: 'CUỐI PHIÊN MỸ', atrMult: 0.9, tpMult: 0.9, note: p + 'CUỐI PHIÊN MỸ (23:30-04:00): Thanh khoản giảm dần, ưu tiên chốt lời.' };
}

async function fetchCandles(symbol, tf, limit) {
    const hdr = { 'User-Agent': 'Mozilla/5.0', 'Cache-Control': 'no-cache' };
    if (symbol === 'XAUUSD' || symbol === 'USOIL' || symbol === 'EURUSD') {
        const iv = tf === 'M5' ? '5m' : (tf === 'M15' ? '15m' : '1h'), rg = tf === 'M5' ? '5d' : (tf === 'M15' ? '1mo' : (tf === 'H4' ? '3mo' : '2mo'));
        const yTicker = symbol === 'USOIL' ? 'CL=F' : (symbol === 'EURUSD' ? 'EURUSD=X' : 'GC=F');
        const yUrl = new URL('https://' + 'query1,finance,yahoo,com'.split(',').join('.') + '/' + ('v8,finance,chart,' + yTicker).split(',').join('/'));
        yUrl.searchParams.set('interval', iv); yUrl.searchParams.set('range', rg); yUrl.searchParams.set('_t', Date.now());
        const reqs = new Array();
        reqs.push(axios.get(yUrl.toString(), { timeout: 6000, headers: hdr }));
        if (symbol === 'XAUUSD' || symbol === 'EURUSD') {
            const base = symbol === 'XAUUSD' ? 'XAU' : 'EUR';
            const sUrl = new URL('https://' + 'forex-data-feed,swissquote,com'.split(',').join('.') + '/' + ('public-quotes,bboquotes,instrument,' + base + ',USD').split(',').join('/'));
            sUrl.searchParams.set('_t', Date.now());
            reqs.push(axios.get(sUrl.toString(), { timeout: 5000, headers: hdr }).catch(function() { return null; }));
        }
        const res = await Promise.all(reqs), r0 = res.at(0).data.chart.result.at(0), q = r0.indicators.quote.at(0), fut = r0.meta.regularMarketPrice;
        const r1 = res.at(1), bid = (r1 && Array.isArray(r1.data) && r1.data.length > 0 && r1.data.at(0).spreadProfilePrices) ? parseFloat(r1.data.at(0).spreadProfilePrices.at(0).bid) : null;
        const off = (bid && fut) ? (bid - fut) : 0;
        let c = new Array();
        for (let i = 0; i < q.close.length; i++) {
            const cl = q.close.at(i), hi = q.high.at(i), lo = q.low.at(i);
            if (cl !== null && hi !== null && lo !== null) {
                const op = (q.open && q.open.at(i) !== null) ? q.open.at(i) : cl;
                const vol = (q.volume && q.volume.at(i) !== null) ? q.volume.at(i) : 0;
                c.push({ open: op + off, high: hi + off, low: lo + off, close: cl + off, vol: vol });
            }
        }
        if (tf === 'H4') {
            const h4 = new Array();
            for (let j = 0; j < c.length; j += 4) {
                const ch = c.slice(j, j + 4);
                const vSum = ch.reduce(function(a, b) { return a + (b.vol || 0); }, 0);
                h4.push({ open: ch.at(0).open, high: Math.max.apply(null, ch.map(function(x) { return x.high; })), low: Math.min.apply(null, ch.map(function(x) { return x.low; })), close: ch.at(-1).close, vol: vSum });
            }
            c = h4;
        }
        if (c.length > 0 && bid) c.at(-1).close = bid;
        return c.slice(-limit);
    }
    const sym = symbol === 'PAXGUSDT' ? 'PAXG-USDT' : symbol.replace('USDT', '-USDT'), tp = tf === 'M5' ? '5min' : (tf === 'H1' ? '1hour' : (tf === 'H4' ? '4hour' : '15min'));
    const u = new URL('https://' + 'api,kucoin,com'.split(',').join('.') + '/' + 'api,v1,market,candles'.split(',').join('/'));
    u.searchParams.set('type', tp); u.searchParams.set('symbol', sym);
    const r = await axios.get(u.toString(), { timeout: 6000 });
    return r.data.data.slice(0, limit).reverse().map(function(x) { return { open: parseFloat(x.at(1)), high: parseFloat(x.at(3)), low: parseFloat(x.at(4)), close: parseFloat(x.at(2)), vol: parseFloat(x.at(5) || 0) }; });
}

function emaArr(p, n) { const out = new Array(); if (!p || p.length === 0) return out; const k = 2 / (n + 1); out.push(p.at(0)); for (let i = 1; i < p.length; i++) out.push(p.at(i) * k + out.at(-1) * (1 - k)); return out; }
function ema(p, n) { const arr = emaArr(p, n); return arr.length > 0 ? arr.at(-1) : 0; }
function macdHist(p) { if (!p || p.length < 35) return { hist: 0, growing: true }; const e12 = emaArr(p, 12), e26 = emaArr(p, 26), line = new Array(); for (let i = 0; i < p.length; i++) line.push(e12.at(i) - e26.at(i)); const sig = emaArr(line, 9), hNow = line.at(-1) - sig.at(-1), hPrev = line.at(-2) - sig.at(-2); return { hist: hNow, growing: Math.abs(hNow) >= Math.abs(hPrev) }; }
function checkWhale(c, isBuy) { if (!c || c.length < 22) return false; const recent = c.slice(-22, -1); const avgVol = recent.reduce(function(a, b) { return a + (b.vol || 0); }, 0) / recent.length; const last = c.at(-2), cur = c.at(-1); return (avgVol > 0 && last.vol > avgVol * 1.35 && (isBuy ? last.close > last.open : last.close < last.open)) || (avgVol > 0 && cur.vol > avgVol * 1.25 && (isBuy ? cur.close > cur.open : cur.close < cur.open)); }
function checkDow(c, isBuy) { if (!c || c.length < 16) return true; const p1 = c.slice(-16, -8), p2 = c.slice(-8); const h1 = Math.max.apply(null, p1.map(function(x) { return x.high; })), l1 = Math.min.apply(null, p1.map(function(x) { return x.low; })); const h2 = Math.max.apply(null, p2.map(function(x) { return x.high; })), l2 = Math.min.apply(null, p2.map(function(x) { return x.low; })); return isBuy ? (h2 >= h1 && l2 >= l1) : (h2 <= h1 && l2 <= l1); }
function detectPattern(c, isBuy) { if (!c || c.length < 3) return ''; const last = c.at(-2), prev = c.at(-3), body = Math.abs(last.close - last.open) || 0.0001; const upperWick = last.high - Math.max(last.open, last.close), lowerWick = Math.min(last.open, last.close) - last.low; if (isBuy && lowerWick > body * 1.6 && upperWick < body * 0.8) return 'Pinbar rút chân tăng M5'; if (!isBuy && upperWick > body * 1.6 && lowerWick < body * 0.8) return 'Pinbar rút râu giảm M5'; if (isBuy && last.close > last.open && prev.close < prev.open && last.close > prev.open) return 'Nến nhấn chìm tăng'; if (!isBuy && last.close < last.open && prev.close > prev.open && last.close < prev.open) return 'Nến nhấn chìm giảm'; return ''; }
function rsi(p, n) { n = n || 14; if (!p || p.length <= n) return 50; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = p.at(i) - p.at(i - 1); if (d >= 0) g += d; else l -= d; } g /= n; l /= n; for (let i = n + 1; i < p.length; i++) { const d = p.at(i) - p.at(i - 1); g = (g * (n - 1) + (d > 0 ? d : 0)) / n; l = (l * (n - 1) + (d < 0 ? -d : 0)) / n; } return l === 0 ? 100 : Math.round(100 - (100 / (1 + g / l))); }
function atr(c, n) { n = n || 14; if (!c || c.length <= n) return 0; let s = 0; for (let i = c.length - n; i < c.length; i++) { const cur = c.at(i), prev = c.at(i - 1); s += Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)); } return s / n; }
async function runAnalysis(symbol, isR) {
    const tasks = new Array();
    tasks.push(fetchCandles(symbol, 'M5', 150)); tasks.push(fetchCandles(symbol, 'M15', 220));
    tasks.push(fetchCandles(symbol, 'H1', 220)); tasks.push(fetchCandles(symbol, 'H4', 80));
    const all = await Promise.all(tasks);
    const m5 = all.at(0), m15 = all.at(1), h1 = all.at(2), h4 = all.at(3);
    const c5 = m5.map(function(x) { return x.close; }), c15 = m15.map(function(x) { return x.close; }), c1h = h1.map(function(x) { return x.close; }), c4h = h4.map(function(x) { return x.close; });
    const pr = c5.at(-1), session = getSessionInfoVN(isR), isGold = (symbol === 'XAUUSD' || symbol === 'PAXGUSDT');
    const up5 = ema(c5, 20) > ema(c5, 50) && pr >= ema(c5, 50), up15 = isR ? (ema(c15, 20) > ema(c15, 50) && pr >= ema(c15, 50)) : (ema(c15, 20) > ema(c15, 50)), up1h = ema(c1h, 20) > ema(c1h, 50), up4h = pr > ema(c4h, 20);
    const above200_15 = pr > ema(c15, 200), above200_1h = pr > ema(c1h, 200);
    const mc15 = macdHist(c15), rVal5 = rsi(c5, 14), rVal15 = rsi(c15, 14), adxVal15 = adx(m15, 14), a5 = atr(m5, 14) || pr * 0.001, a15 = atr(m15, 14) || pr * 0.002;
    const isBuy = isGold ? up15 : up5, ok200 = (isBuy === above200_15) && (isBuy === above200_1h), okMacd = isBuy ? mc15.hist > 0 : mc15.hist < 0;
    const whale15 = checkWhale(m15, isBuy), whale60 = checkWhale(h1, isBuy), dowOk = checkDow(m15, isBuy);
    const pat = detectPattern(m5, isBuy), triggerReady = isR ? ((up5 === up15) && (up15 === up1h) && ok200 && dowOk) : (isGold ? (up5 === up15) : true);
    const isOver = isBuy ? (rVal5 >= 72 || rVal15 >= 75) : (rVal5 <= 28 || rVal15 <= 25), isSideway = adxVal15 < 20;
    const isWait = isR && (isSideway || !triggerReady || session.name === 'GIAO PHIÊN');
    const conf = Math.max(40, Math.min((isR ? 48 : 54) + (triggerReady ? 14 : -6) + (ok200 ? 9 : -8) + (dowOk ? 6 : -5) + (whale15 ? 4 : 0) + (whale60 ? 4 : 0) + (okMacd ? 5 : -3) + (pat ? 5 : 0) + (isBuy === up4h ? 5 : 0) + (isSideway ? -12 : 4) + (isOver ? -8 : 0), 96));
    const dec = symbol === 'EURUSD' ? 5 : (pr < 10 ? 4 : 2), baseAtr = isGold ? (a15 * 0.68 * session.atrMult) : (a5 * session.atrMult), pull = (isOver || !triggerReady) ? 0.65 : 0.35;
    const e1 = +(isBuy ? pr - baseAtr * pull : pr - baseAtr * 0.12).toFixed(dec), e2 = +(isBuy ? pr + baseAtr * 0.12 : pr + baseAtr * pull).toFixed(dec), mid = (e1 + e2) / 2;
    const sl = +(isBuy ? e1 - baseAtr * 2.0 : e2 + baseAtr * 2.0).toFixed(dec), risk = Math.abs(mid - sl);
    const t1 = +(isBuy ? mid + risk * 1.1 * session.tpMult : mid - risk * 1.1 * session.tpMult).toFixed(dec);
    const t2 = +(isBuy ? mid + risk * 1.8 * session.tpMult : mid - risk * 1.8 * session.tpMult).toFixed(dec);
    const t3 = +(isBuy ? mid + risk * 2.6 * session.tpMult : mid - risk * 2.6 * session.tpMult).toFixed(dec);
    const rr = risk > 0 ? (Math.abs(t2 - mid) / risk).toFixed(1) : '1.8', okH4 = (isBuy && up4h) || (!isBuy && !up4h);
    const statusNote = isSideway ? 'CẢNH BÁO SIDEWAY (ADX M15: ' + adxVal15 + '): Biên độ hẹp, dễ quét 2 đầu — đứng ngoài quan sát.' : (!ok200 ? 'CẢNH BÁO EMA 200: Giá ngược xu hướng lớn EMA200 — rủi ro hồi giả.' : (!dowOk ? 'CẢNH BÁO DOW M15: Cấu trúc Đỉnh/Đáy chưa xác nhận — ưu tiên canh Limit.' : (!triggerReady ? 'CHỜ NHỊP ĐỒNG THUẬN: Khung M5/M15/H1 chưa đồng pha.' : 'XÁC NHẬN FULL GIÁP (ADX ' + adxVal15 + ' + DOW + EMA200): Đủ điều kiện vào chiều ' + (isBuy ? 'MUA.' : 'BÁN.'))));
    const whaleNote = 'Cá mập 15p: ' + (whale15 ? 'CÓ DÒNG TIỀN' : 'Bình thường') + ' | Cá mập 60p: ' + (whale60 ? 'CÓ DÒNG TIỀN' : 'Bình thường') + ' | Dow M15: ' + (dowOk ? 'ĐẠT' : 'LỆCH') + '.';
    const paNote = 'EMA200: ' + (ok200 ? 'THUẬN' : 'NGƯỢC') + ' | MACD M15: ' + (okMacd ? (mc15.growing ? 'TĂNG TỐC' : 'GIẢM TỐC') : 'LỆCH PHA') + (pat ? ' | Nến: ' + pat + '.' : '.');
    const reasonArr = new Array();
    reasonArr.push(session.note); reasonArr.push(statusNote); reasonArr.push(whaleNote); reasonArr.push(paNote);
    reasonArr.push('EMA Đa khung: M5 ' + (up5 ? 'TĂNG' : 'GIẢM') + ' (RSI ' + rVal5 + ') | M15 ' + (up15 ? 'TĂNG' : 'GIẢM') + ' | H1 ' + (up1h ? 'TĂNG' : 'GIẢM') + ' | H4 ' + (okH4 ? 'THUẬN.' : 'NGƯỢC.'));
    return { symbol: symbol, action: isWait ? 'ĐỨNG NGOÀI' : (isBuy ? 'MUA' : 'BÁN'), trendDir: isBuy ? 'MUA' : 'BÁN', isWait: isWait, source: isR ? 'PHIÊN BẢN R • FULL SNIPER' : (isGold ? 'RADAR + SNIPER PRO' : 'RADAR ĐA KHUNG'), time: new Date().toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }), price: pr, decimals: dec, confidence: conf, levels: { entryLow: e1, entryHigh: e2, sl: sl, tp1: t1, tp2: t2, tp3: t3, rr: '1 : ' + rr }, reasons: reasonArr, quota: quotaState };
}

async function processAnalyze(req, res, forceR) {
    const symbol = (req.body && req.body.symbol) ? req.body.symbol : 'XAUUSD', isR = forceR || (req.body && req.body.mode === 'R');
    try {
        const result = await runAnalysis(symbol, isR);
        await sendDiscordAlert(result, false);
        res.json(result);
    } catch (e) { res.status(500).json({ error: 'Lỗi API: ' + e.message }); }
}

app.get('/', function(req, res) { res.sendFile(path.join(process.cwd(), 'public', 'index.html')); });
app.post('/api/analyze', function(req, res) { return processAnalyze(req, res, false); });
app.post('/api/r-analyze', function(req, res) { return processAnalyze(req, res, true); });
app.get('/api/cron', async function(req, res) {
    const sym = req.query.symbol || 'XAUUSD';
    try {
        const result = await runAnalysis(sym, true);
        await sendDiscordAlert(result, true);
        res.json({ ok: true, symbol: sym, action: result.action, confidence: result.confidence, time: result.time });
    } catch (e) { res.status(500).json({ error: e.message }); }
});
if (require.main === module) app.listen(PORT);
module.exports = app;
