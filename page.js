const SNAP = __SNAPSHOT__;

let DATA = SNAP || { slots: {} };
let CUR = null;
let REFRESHING = false;

// 更新按钮的触发代理（Cloudflare Worker）。留空则走浏览器本地实时重算
const WORKER_URL = '';

/* ================== 实时重算引擎 ==================
 * 这是纯静态站，浏览器跑不了 Python。所以：「预埋历史 + 实时价 → 前端复算」
 *   · 历史：data.json 每行带 hist（最近 300 根收盘）、mkt.closes（沪深300）。
 *           绝大多数标的是不复权；标 fq="qfq" 的行（重庆水务）整条是前复权，
 *           但前复权最后一根 = 实际收盘，所以与实时报价同口径，算法完全不用改
 *   · 实时：qt.gtimg.cn 批量报价，一次请求拿全部标的，ACAO:* 可直接跨域
 *   · 算法：逐行复刻 ci/update_ci.py 的 MA6 / BIAS6 / RSI14 Wilder /
 *           buy 闭式解 / 卖点反解 / MA60·MA250 夹逼窗口，口径完全一致
 *   · 门控：bt.mkt='bear' 需要大盘空头，其余真值需要大盘多头（与后端一致）
 * 结果：点一下 1 秒内出结果，不用等 Actions 那 2 分钟。
 */
const QT_URL = 'https://qt.gtimg.cn/q=';
const TODAY = (function () {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }); }
  catch (e) {
    const d = new Date();
    return new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60000).toISOString().slice(0, 10);
  }
})();
let LIVE_AT = '';        // 交易所时间戳 HH:MM:SS
let LAST_TS = '';        // 最近一次报价里的交易所时间戳（YYYYMMDDHHMMSS）
let LIVE_STALE = 0;      // 因数据陈旧未能重算的只数

function _avg(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / a.length; }

// 收盘价连续下跌天数（最后一根已含实时价），与后端 down_streak() 同口径
function downStreak(c) {
  let k = 0;
  for (let i = c.length - 1; i > 0; i--) {
    if (Number(c[i]) < Number(c[i - 1])) k++; else break;   // 严格口径，与回测一致
  }
  return k;
}

// Wilder 平滑到最后一根的 (平均涨幅, 平均跌幅)
function _wilderState(c, n) {
  n = n || 14;
  let au = 0, ad = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) au += d; else ad -= d; }
  au /= n; ad /= n;
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    au = (au * (n - 1) + (d > 0 ? d : 0)) / n;
    ad = (ad * (n - 1) + (d < 0 ? -d : 0)) / n;
  }
  return [au, ad];
}

function rsiN(c, n) {
  if (c.length < n + 1) return 50;
  const s = _wilderState(c, n);
  return s[1] === 0 ? 100 : 100 - 100 / (1 + s[0] / s[1]);
}
function rsi14(c) { return rsiN(c, 14); }

// RSI 触发价：假设 5 个交易日匀速走到目标位（单日跳到位不现实，会算出离谱的涨幅）
function rsiPriceFor(c, target, n) {
  n = n || 14;                       // 高频档 RSI10 传 10
  const days = 5, last = c[c.length - 1];
  const st = _wilderState(c, n), au0 = st[0], ad0 = st[1];
  const at = function (p) {
    const step = Math.pow(p / last, 1 / days);
    let px = last, a = au0, b = ad0;
    for (let k = 0; k < days; k++) {
      const nx = px * step, ch = nx - px;
      a = (a * (n - 1) + (ch > 0 ? ch : 0)) / n;
      b = (b * (n - 1) + (ch < 0 ? -ch : 0)) / n;
      px = nx;
    }
    return b <= 0 ? 100 : 100 - 100 / (1 + a / b);
  };
  let lo = last * 0.55, hi = last * 1.7, fLo = at(lo), fHi = at(hi);
  if ((fLo - target) * (fHi - target) > 0) return last;   // 目标在可达区间外
  for (let k = 0; k < 70; k++) {
    const mid = (lo + hi) / 2;
    if ((at(mid) - target) * (fLo - target) > 0) { lo = mid; fLo = at(mid); }
    else { hi = mid; }
  }
  return (lo + hi) / 2;
}

// BIAS6 闭式解：P = s5×(1+k)÷(5−k)，s5 为「不含今日」的最近 5 日收盘和
// 直接用 ma6×(1+k) 会偏高——因为价格下跌本身也会把 MA6 拉低
function biasPrice(c, k, n) {
  n = n || 6;                        // 高频档 BIAS5 传 5
  if (c.length < n) return c[c.length - 1];
  let s = 0;
  for (let i = c.length - n; i < c.length - 1; i++) s += c[i];
  return s * (1 + k / 100) / (n - 1 - k / 100);
}

// 明日收盘要站上 MAn 的最低价：明日 MAn=(s(n−1)+C)/n，令 C>MAn 得 C>s(n−1)/(n−1)
function maFloor(c, n) {
  if (c.length < n) return null;
  let s = 0;
  for (let i = c.length - (n - 1); i < c.length; i++) s += c[i];
  return s / (n - 1);
}
function ma60Floor(c) { return maFloor(c, 60); }

/* 卖侧只有均线条件时的卖点（如「收盘站上 MA60」）。这类规则没有固定触发价，
 * 卖点就是那条线，每天滚动——与后端 sell_line_price() 同一算法，保证两处一致。 */
function sellLinePx(conds, c) {
  const ups = [], dns = [];
  for (let i = 0; i < conds.length; i++) {
    const k = conds[i];
    let f = null;
    if (k[0] === 'ma60') f = ma60Floor(c);
    else if (k[0] === 'ma250') f = maFloor(c, 250);
    else if (k[0] === 'ma250up') f = ma250UpFloor(c);
    else continue;
    if (f === null) return null;
    if (k[1] === '<') dns.push(f); else ups.push(f);
  }
  if (!ups.length && !dns.length) return null;
  if (ups.length && dns.length) return null;
  return ups.length ? Math.max.apply(null, ups) : Math.min.apply(null, dns);
}

// 明日 MA250 仍要高于 20 日前的 MA250：C > 250A − s249
function ma250UpFloor(c) {
  const n = 250, back = 20;
  if (c.length < n + back - 1) return null;
  let s249 = 0;
  for (let i = c.length - (n - 1); i < c.length; i++) s249 += c[i];
  let sa = 0;
  for (let i = c.length - (n + back - 1); i < c.length - (back - 1); i++) sa += c[i];
  return sa - s249;          // = 250·A − s249，A 为 20 日前那根 MA250
}

function parseRule(rule) {
  const out = [];
  String(rule || '').replace(/且/g, '|').split('|').forEach(function (p) {
    p = p.replace(/\s/g, '');
    if (!p) return;
    if (p.indexOf('RSI14') === 0) {
      const op = p.indexOf('<') >= 0 ? '<' : '>';
      out.push(['rsi', op, parseFloat(p.split(op)[1]), 14]);
    } else if (p.indexOf('RSI10') === 0) {
      const op = p.indexOf('<') >= 0 ? '<' : '>';
      out.push(['rsi', op, parseFloat(p.split(op)[1]), 10]);
    } else if (p.indexOf('BIAS6') === 0) {
      const op = p.indexOf('<') >= 0 ? '<' : '>';
      out.push(['bias', op, parseFloat(p.split(op)[1].replace('%', '').replace('+', '')), 6]);
    } else if (p.indexOf('BIAS5') === 0) {
      const op = p.indexOf('<') >= 0 ? '<' : '>';
      out.push(['bias', op, parseFloat(p.split(op)[1].replace('%', '').replace('+', '')), 5]);
    } else if (p.indexOf('连跌') === 0) {
      const m = p.match(/(\d+)\s*天/);
      if (m) out.push(['streak', '>=', parseFloat(m[1]), parseInt(m[1], 10)]);
    } else if (p.indexOf('MA250') === 0) {
      out.push(p.indexOf('升') >= 0
        ? ['ma250up', '>', 0]
        : ['ma250', (p.indexOf('上') >= 0 || p.indexOf('>') >= 0) ? '>' : '<', 0]);
    } else if (p.indexOf('MA60') === 0) {
      out.push(['ma60', (p.indexOf('上') >= 0 || p.indexOf('>') >= 0) ? '>' : '<', 0]);
    } else if (p.indexOf('峰值回撤') >= 0 || p.toUpperCase().indexOf('TRAIL') === 0) {
      const m = p.match(/([\d.]+)\s*%/);
      if (m) out.push(['trail', '<', parseFloat(m[1])]);
    }
  });
  return out;
}

// 合取条件 → 可成交区间 (lo, hi, nowin, why)。买侧混入 MA60上 / MA250上 时是夹逼：
// 价格必须「在均线之上」同时又「乖离够低」，两者贴住时区间为空，没有买点。
// 2026-11-12：MA250下 / MA60下 则给上界（与「上」共用同一个临界点，方向相反）。
function critWindow(conds, c, ma6) {
  // 买侧 = 条件里有「阈值向下」的 rsi/bias；均线条件只给下界，不能拿 conds[0] 判方向
  const buySide = conds.some(k => (k[0] === 'rsi' || k[0] === 'bias') && k[1] === '<');
  const pts = [], floors = [];
  let why = '';
  for (let i = 0; i < conds.length; i++) {
    const k = conds[i];
    const period = k.length > 3 ? k[3] : (k[0] === 'rsi' ? 14 : 6);
    if (k[0] === 'trail' || k[0] === 'streak') continue;   // 跟踪止盈/连跌天数没有固定触发价
    let f;
    if (k[0] === 'ma60') f = ma60Floor(c);
    else if (k[0] === 'ma250') f = maFloor(c, 250);
    else if (k[0] === 'ma250up') f = ma250UpFloor(c);
    else { pts.push(k[0] === 'rsi' ? rsiPriceFor(c, k[2], period) : biasPrice(c, k[2], period)); continue; }
    if (f === null) return [null, null, true, '历史不足'];   // 算不出均线，不给假买点
    // MA250下 / MA60下 用的临界点与「上」是同一个数，但不等号方向相反：
    // 它是价格上界（要跌破它才成立），必须放进 pts；否则会算成夹逼区间、报出假买点。
    if ((k[0] === 'ma60' || k[0] === 'ma250') && k[1] === '<') pts.push(f);
    else floors.push(f);
  }
  const lo0 = floors.length ? Math.max.apply(null, floors) : null;
  if (!pts.length) return [lo0, null, false, ''];
  if (buySide) {
    const hi = Math.floor(Math.min.apply(null, pts) * 100) / 100 - 0.01;  // 让 1 分，避开边界
    if (lo0 !== null) {
      const lo = Math.ceil(lo0 * 100) / 100 + 0.01;
      if (lo >= hi) return [lo, hi, true, '贴线'];
      return [lo, hi, false, ''];
    }
    return [null, hi, false, ''];
  }
  return [null, Math.ceil(Math.max.apply(null, pts) * 100) / 100 + 0.01, false, ''];
}

/* 买点「N 日匀速跌到位」口径（bt.buySim）：单日跳到位时 MA6 几乎不动，
 * biasPrice() 算出的价偏高；阴跌时 MA6 跟着下移，必须跌更深才满足同一阈值。
 * 圣农发展的策略卡用的就是这个口径（14.71 vs 单日 15.52），看板必须一致，
 * 否则同一条规则在两处报出两个买点。含均线条件时返回 null，交给 critWindow。 */
function simBuyPrice(conds, c, days) {
  if (!conds.length || c.length < 20) return null;
  for (let i = 0; i < conds.length; i++) {
    if (conds[i][0] !== 'rsi' && conds[i][0] !== 'bias') return null;
  }
  const last = c[c.length - 1], base = c.slice(-400);
  const at = function (p) {
    const step = Math.pow(p / last, 1 / days);
    let px = last;
    const cs = base.slice();
    for (let k = 0; k < days; k++) { px *= step; cs.push(px); }
    return [rsi14(cs), (cs[cs.length - 1] / _avg(cs.slice(-6)) - 1) * 100];
  };
  const ok = function (p) {
    const v = at(p);
    for (let i = 0; i < conds.length; i++) {
      const k = conds[i], x = k[0] === 'rsi' ? v[0] : v[1];
      if (!(k[1] === '<' ? x < k[2] : x > k[2])) return false;
    }
    return true;
  };
  let lo = last * 0.40, hi = last * 1.05;
  if (!ok(lo)) return null;                       // 跌 60% 都不触发：现价已满足或无解
  for (let i = 0; i < 90; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

function hitTest(conds, rsi, bias6, price, ma60, ma250, up250, rsi10, bias5, streak) {
  for (let i = 0; i < conds.length; i++) {
    const ind = conds[i][0], op = conds[i][1], val = conds[i][2];
    const period = conds[i].length > 3 ? conds[i][3] : (ind === 'rsi' ? 14 : 6);
    let ok;
    if (ind === 'ma60' || ind === 'ma250') {
      const line = ind === 'ma60' ? ma60 : ma250;
      if (!line) return false;
      const up = price > line; ok = (op === '>') ? up : !up;
    } else if (ind === 'ma250up') {
      if (up250 === null || up250 === undefined) return false;
      ok = !!up250;
    } else if (ind === 'trail') {
      return false;                      // 由 recalcRow 用持仓峰值单独判断
    } else if (ind === 'streak') {
      if (streak === undefined || streak === null) return false;
      ok = op === '>=' ? streak >= val : (op === '<=' ? streak <= val : (op === '>' ? streak > val : streak < val));
    } else {
      let cur;
      if (ind === 'rsi') cur = period === 14 ? rsi : (rsi10 !== undefined && rsi10 !== null ? rsi10 : rsi);
      else cur = period === 6 ? bias6 : (bias5 !== undefined && bias5 !== null ? bias5 : bias6);
      ok = (op === '<') ? cur < val : cur > val;
    }
    if (!ok) return false;
  }
  return true;
}

function gapOf(price, ref, side) {
  if (!ref) return null;
  const v = side === 'buy' ? (ref - price) / price * 100 : (price - ref) / ref * 100;
  return Math.round(v * 10) / 10;
}

// 一行 = 预埋历史 + 今日实时价（当天已有一根就替换，否则追加）
function recalcRow(r, price, mktBull, dayHigh) {
  const h = (r.hist || []).slice();
  if (h.length < 20) return null;
  const lag = r.histDate ? (Date.parse(TODAY) - Date.parse(r.histDate)) / 864e5 : 99;
  if (!(lag >= 0 && lag <= 4)) return null;          // 基准太旧，宁可不算也不给错数
  const pushed = r.histDate !== TODAY;
  if (!pushed) h[h.length - 1] = price; else h.push(price);
  // 连跌用后端给的干净日线（剔除周末补的重复价 bar），只在价格真正变动时追加当日。
  const sh = (r.streak_hist && r.streak_hist.length >= 20) ? r.streak_hist.slice() : h.slice();
  const shd = r.streak_histDate || r.histDate;
  if (shd === TODAY) sh[sh.length - 1] = price;
  else if (Math.abs(price - sh[sh.length - 1]) > 1e-9) sh.push(price);

  const ma6 = _avg(h.slice(-6));
  const sma60 = h.length >= 60 ? _avg(h.slice(-60)) : _avg(h);
  const sma250 = h.length >= 250 ? _avg(h.slice(-250)) : null;
  let up250 = null, slope250 = null;
  if (sma250 !== null && h.length >= 270) {
    const a250 = _avg(h.slice(-269, -19));           // 20 日前的 MA250
    up250 = sma250 > a250;
    slope250 = (sma250 / a250 - 1) * 100;
  }
  const rsi = rsi14(h);
  const bias6 = (price / ma6 - 1) * 100;
  const ma5 = _avg(h.slice(-5));
  const bias5 = (price / ma5 - 1) * 100;
  const rsi10 = h.length >= 11 ? rsiN(h, 10) : rsi;
  const bc = parseRule(r.buy_rule), sc = parseRule(r.sell_rule);
  const streak = downStreak(sh);
  let bw = critWindow(bc, h, ma6);
  const sw = critWindow(sc, h, ma6);
  const streakReqCond = bc.find(k => k[0] === 'streak');
  const streakReq = streakReqCond ? streakReqCond[2] : null;
  let streakNeed = null;
  if (streakReq !== null) {              // 状态条件：买点列显示进度，不报单一价格
    streakNeed = Math.max(0, streakReq - streak);
    bw = streakNeed === 0 ? [null, price, false, ''] : [null, null, false, '还需' + streakNeed + '天连跌'];
  }
  const simDays = (r.bt && r.bt.buySim) || 0;
  if (simDays) {                                   // 走「N 日匀速」口径，与策略卡对齐
    const sp = simBuyPrice(bc, h, simDays);
    if (sp !== null) {
      const dg = Math.abs(price) < 10 ? 3 : 2;
      bw = [null, Math.floor(sp * Math.pow(10, dg)) / Math.pow(10, dg), false, ''];
    }
  }
  const mktReq = (r.bt && r.bt.mkt) || null;
  const blocked = mktReq === 'bear' ? !!mktBull : (!!mktReq && !mktBull);
  const bHit = hitTest(bc, rsi, bias6, price, sma60, sma250, up250, rsi10, bias5, streak);

  /* 跟踪止盈：卖点 = 持仓期最高价 × (1−N%)，没有固定值。
   * 持仓状态由后端按规则从前跑一遍得出（r.pos）；盘中创了新高就用实时最高价顶上去，
   * 这样 17% 的基准始终是「到过哪儿」而不是「昨天收在哪」。空仓则没有卖点。 */
  let pos = r.pos || null, sellPx = null, tpNow = null;
  // 固定止盈：卖点 = 策略买点价×(1+tp%)，纯按规则算，与用户填的成本价（持股）无关。
  // 买点价与买点列同一口径；无买点价则无止盈价——这同样是规则判断，不是持股判断。
  const tpPct = (r.bt && r.bt.tp) || r.tp || 0;
  const tpBase = bw[1];
  if (tpPct > 0 && tpBase != null) {
    const tgt = tpBase * (1 + tpPct / 100);
    tpNow = { px: tgt, tp: tpPct };
    sellPx = tgt;
  } else if (r.trail) {
    if (pos) {
      const hi = Math.max(Number(dayHigh) || 0, price);
      const pk = Math.max(Number(pos.peak) || 0, hi);
      pos = { in: pos.in, entry: pos.entry, peak: Number(pk.toFixed(2)), peakDate: pos.peakDate };
      sellPx = pk * (1 - r.trail / 100);
    }
  } else if (!(r.bt && r.bt.tp)) {
    sellPx = sw[1];
    // 卖侧是「站上 MA60」这类均线条件时 critWindow 给不出固定价，卖点由均线兜底
    if (sellPx === null) sellPx = sellLinePx(sc, h);
  }
  const sHit = tpNow
    ? (price >= sellPx - 1e-9)
    : (r.trail
      ? (!!pos && price <= sellPx + 1e-9)
      : hitTest(sc, rsi, bias6, price, sma60, sma250, up250, rsi10, bias5, streak));

  const o = {};
  for (const k in r) o[k] = r[k];
  const dec = ETF_CODES[r.code] ? 3 : 2;
  o.price = Number(price.toFixed(dec));
  o.rsi = Number(rsi.toFixed(1));
  o.bias6 = Number(bias6.toFixed(2));
  o.rsi10 = Number(rsi10.toFixed(1));
  o.bias5 = Number(bias5.toFixed(2));
  o.ma60 = Number(sma60.toFixed(2));
  o.ma250 = sma250 === null ? null : Number(sma250.toFixed(2));
  o.ma250up = up250;
  o.ma250slope = slope250 === null ? null : Number(slope250.toFixed(2));
  o.buy = (bw[1] === null) ? null : Number(bw[1].toFixed(dec));
  o.buy_lo = (bw[0] === null) ? null : Number(bw[0].toFixed(dec));
  o.nowin = !!bw[2];
  o.nowhy = bw[3] || '';
  o.streak = streak;
  o.streak_req = streakReq;
  o.streak_need = streakNeed;
  o.sell = (sellPx === null) ? null : Number(sellPx.toFixed(dec));
  o.trail = r.trail || null;
  o.pos = pos;
  o.gap_buy = bw[2] ? null : gapOf(price, bw[1], 'buy');
  o.gap_sell = gapOf(price, sellPx, 'sell');
  o.d5 = Number((((price / h[h.length - 6]) - 1) * 100).toFixed(1));
  o.status = bHit ? (blocked ? 'wait' : 'buy') : (sHit ? 'sell' : 'wait');
  o.blocked = (blocked && bHit) ? (mktReq === 'bear' ? '待大盘转空' : '大盘拦') : '';
  o.intraday = true;
  return o;
}

// 腾讯批量报价（GBK），一次请求取全部标的
async function fetchQuotes(syms) {
  const res = await fetch(QT_URL + syms.join(','), { cache: 'no-store' });
  if (!res.ok) throw new Error('报价接口 HTTP ' + res.status);
  const buf = await res.arrayBuffer();
  let txt;
  try { txt = new TextDecoder('gbk').decode(buf); }
  catch (e) { txt = new TextDecoder('gb18030').decode(buf); }   // 老 Safari 兜底
  const map = {};
  txt.split(';').forEach(function (line) {
    const m = line.match(/v_([a-z]{2}\d{6})="([^"]*)"/);
    if (!m) return;
    const f = m[2].split('~');
    const px = parseFloat(f[3]) || parseFloat(f[4]);
    if (!px || !isFinite(px)) return;
    map[m[1]] = {
      price: px, prev: parseFloat(f[4]) || px,
      high: parseFloat(f[33]) || px, low: parseFloat(f[34]) || px,
      t: f[30] || '',
    };
  });
  return map;
}

function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(el._tm);
  el._tm = setTimeout(function () { el.style.opacity = '0'; }, 2600);
}


// 视图只有两种：base = 定时任务写下的快照，live = 点「更新」后按实时价重算的结果。
// data.json 里的档位名（1505 / live）是后端的排程细节，页面不再拿它做 tab。
function baseSlot() {
  const s = DATA.slots || {};
  return s[DATA.updated_slot] || s.live || s['1505'] || s[Object.keys(s)[0]] || null;
}

function viewSlot() {
  return (CUR === 'live' && DATA.slots.live) ? DATA.slots.live : baseSlot();
}

// 触发股票排前面；同档位内按「离买点/卖点还差多少」排序
function sortRows(rows) {
  const rank = { buy: 0, sell: 1, wait: 2 };
  const gb = r => r.nowin ? -999 :
    ((r.streak_need !== null && r.streak_need !== undefined && r.streak_need > 0)
      ? -r.streak_need                       // 连跌进度：还差 N 天 ≈ 还需跌 N%，同尺度排序
      : ((r.gap_buy === null || r.gap_buy === undefined)
        ? fallbackGap(r) : Number(r.gap_buy)));
  return rows.slice().sort((a, b) => {
    const sa = effStatus(a), sb = effStatus(b);
    const ra = rank[sa] ?? 3, rb = rank[sb] ?? 3;
    if (ra !== rb) return ra - rb;
    if (sa === 'buy') return gb(b) - gb(a);           // 突破买点的幅度越大越靠前
    if (sa === 'sell') return (Number(b.gap_sell) || 0) - (Number(a.gap_sell) || 0);
    return gb(b) - gb(a);                                    // 等待中：最接近买点的靠前
  });
}

// 旧版 data.json 没有 gap_* 字段时，用现价/买点现算（口径与后端一致）
function fallbackGap(r) {
  if (!r.buy || !r.price) return -999;
  return (r.buy - r.price) / r.price * 100;
}

// 只有 ETF 才有 3 位小数（最小变动 0.001），普通 A 股一律 2 位。
// 旧版用「价格 < 10 元」来猜 3 位，会把海澜之家 6.17 显示成 6.170 这类假 3 位。
const ETF_CODES = { '515080': true, '515080H': true, '520550': true, '159545': true };
function pdec(r) { return (r && ETF_CODES[r.code]) ? 3 : 2; }

function fmt(n, d) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  if (d === undefined) d = 2;
  return Number(n).toFixed(d);
}

// 距买点：负=还需跌，正=已低于买点（进入买区）
function gapBuyHtml(r) {
  if (r.nowin) {
    // 窗口为空有两种成因，别混成一句话：
    // ① 现价还在年线之下 → 得先涨上去，下界（年线临界价）有意义，显示 ≥
    // ② 现价已在年线之上 → 是「再跌 3% 就破线」，下界不是买点，给了会误导
    const above = r.buy_lo && r.price && Number(r.price) >= Number(r.buy_lo);
    const t = r.nowhy === '历史不足' ? '数据不足，待补'
      : (above ? (String(r.buy_rule).indexOf('MA250') >= 0 ? '再跌就破年线' : '再跌就破 MA60')
        : (/MA250上|MA60上/.test(r.buy_rule) ? '站上才谈买点' : '贴线，无买点'));
    return '<i class="gap">' + t + '</i>';
  }
  const g = (r.gap_buy === null || r.gap_buy === undefined) ? fallbackGap(r) : Number(r.gap_buy);
  if (!isFinite(g)) return '';
  if (g > 0.05) return '<i class="gap pos">已低 ' + g.toFixed(1) + '%</i>';
  if (g > -0.05) return '<i class="gap pos">正好触价</i>';
  // 还需跌不到 2%：橙色标出，扫一眼就知道谁快到了
  if (g > -2) return '<i class="gap near">还需跌 ' + Math.abs(g).toFixed(1) + '%</i>';
  return '<i class="gap">还需跌 ' + Math.abs(g).toFixed(1) + '%</i>';
}

// 距卖点：正=已超卖点，负=还需涨
function gapSellHtml(r) {
  const g = r.gap_sell === null || r.gap_sell === undefined ? null : Number(r.gap_sell);
  if (g === null || !isFinite(g)) return '';
  if (g > 0.05) return '<i class="gap sell">已超 ' + g.toFixed(1) + '%</i>';
  if (g > -2) return '<i class="gap near">还需涨 ' + Math.abs(g).toFixed(1) + '%</i>';
  return '<i class="gap">还需涨 ' + Math.abs(g).toFixed(1) + '%</i>';
}

function btText(bt) {
  if (!bt) return '';
  let s = '回测 ' + (bt.n || '—') + ' 笔 · 胜率 ' + fmt(bt.win, 1) + '% · 累计 ';
  s += (bt.total > 0 ? '+' : '') + fmt(bt.total, 0) + '%';
  if (bt.stop) s += ' · 止损 ' + bt.stop + '%';
  if (bt.tp) s += ' · 止盈 +' + bt.tp + '%（按买点）';
  // 样本少于 20 笔的策略统计可靠性弱，给个不刺眼的提示，别让人按胜率线性外推
  if (bt.n && bt.n < 20) {
    s += ' · <span style="color:#d98324">样本少</span>';
  }
  return s;
}

// 年线摘要（只有买卖规则里带 MA250 的标的才显示）：年线值 + 20 日斜率 + 现价距年线
function ma250Text(r) {
  if (r.ma250 === null || r.ma250 === undefined || !r.price) return '';
  if (String(r.buy_rule || '').indexOf('MA250') < 0) return '';
  const d = (r.price / r.ma250 - 1) * 100;
  let s = ' ｜ <span class="nw">年线 ' + fmt(r.ma250, 2);
  if (r.ma250up !== null && r.ma250up !== undefined) {
    s += ' <i class="gap ' + (r.ma250up ? 'pos' : 'sell') + '">' +
      (r.ma250up ? '↑' : '↓') +
      (r.ma250slope === null || r.ma250slope === undefined ? '' : Math.abs(r.ma250slope).toFixed(2) + '%') +
      '</i>';
  }
  s += '</span> <span class="nw">现价距年线 <b class="' + (d >= 0 ? 'up' : 'down') + '">' +
    (d >= 0 ? '+' : '') + d.toFixed(1) + '%</b></span>';
  return s;
}

// 跟踪止盈说明：卖点不是常数，得说清它怎么来的，否则「—」会被当成坏了
function trailText(r) {
  if (!r.trail) return '';
  const pct = (1 - r.trail / 100).toFixed(2);
  if (r.pos) {
    return ' ｜ <span class="nw">卖点＝峰值 ' + fmt(r.pos.peak, pdec(r)) + '（' + r.pos.peakDate + '）× ' +
      pct + '，创新高会自动上移</span>';
  }
  return ' ｜ <span class="nw">按策略规则当前无峰值：暂无卖点（与是否持股无关）</span>';
}

/* 卖点是均线（selldyn，如「收盘站上 MA60」）时，卖点＝那条线的当日值，逐日滚动。
 * 不加这句，用户会把 4.95 当成可以挂单的固定止盈价——明天均线一走就错位。 */
function dynText(r) {
  if (!r.selldyn) return '';
  return ' ｜ <span class="nw">卖点＝' + r.selldyn + ' 当日值，随均线逐日滚动（不是固定价）</span>';
}

/* ================== 持仓成本 ==================
 * 用户填的成本价只存在浏览器 localStorage，不上传、不进 data.json。
 * 有了成本才能回答三个问题：现在赚亏多少、涨到卖点能赚多少、跌到止损亏多少。
 * 止损幅度取该票自己的回测参数 bt.stop（如扬杰 10%），没有就如实说「未设」，
 * 不要随便套一个 -10% 冒充策略风控。
 */
var POS_KEY = 'sig_pos_v1';
var POS = {};
var ROWREF = {};

function savePos() {
  try { localStorage.setItem(POS_KEY, JSON.stringify(POS)); } catch (e) {}
}

try { POS = JSON.parse(localStorage.getItem(POS_KEY) || '{}') || {}; } catch (e) { POS = {}; }

/* 只需成本价：旧版存 {code: 12.34}，后来存过 {code:{cost,qty}}。
 * 现在只用 cost，载入时统一成 {code:{cost}}，旧数据不丢、也不必手动迁移。 */
(function () {
  var changed = false;
  Object.keys(POS).forEach(function (k) {
    var v = POS[k];
    if (typeof v === 'number' || typeof v === 'string') {
      POS[k] = { cost: Number(v) || 0 }; changed = true;
    } else if (!v || typeof v !== 'object') {
      delete POS[k]; changed = true;
    } else {
      var c = Number(v.cost) || 0;
      if (v.qty !== undefined || v.cost !== c) { POS[k] = { cost: c }; changed = true; }
    }
  });
  if (changed) savePos();
})();

function posCost(code) { var p = POS[code]; return p ? (Number(p.cost) || 0) : 0; }

/* ============ 持仓视图：填了成本价就切换重点 ============
 * 有成本 = 已持仓，不用再提醒买入价；重点只有两件事：卖点在哪、止损在哪。
 * 不记股数、不算金额，避免多填一堆东西。成本价纯前端 localStorage，不上传、不进 data.json。
 */
function hasCost(r) { return posCost(r.code) > 0 && Number(r.price) > 0; }

// 状态归一口径：
//  ① 空仓的票没有股可卖：后端按规则算出的「卖出」对空仓只是已失效的历史信号，统一按观察处理。
//  ② 已持仓（填了成本价）的票：状态显示「持仓」，不再出现「买入」或「等待」；
//     唯一例外是触发了卖出——这正是持仓最该提醒的信号，必须保留成「卖出」。
function effStatus(r) {
  const st = r.status || 'wait';
  // 买入信号跟持股无关，照常按规则显示。
  // 卖出只在持股（填成本）时提示：空仓没股可卖，规则算出的卖出是失效信号，按观察处理。
  if (st === 'sell' && !hasCost(r)) return 'wait';
  return st;
}

// 风控价：优先用回测硬止损 bt.stop（相对成本）。
// 没有硬止损的票分两类：
//   ① 趋势票（买入条件含 MA60，如中国平安「MA60上」）——跌破 MA60 = 趋势假设被推翻，沿用 MA60 当风控线；
//   ② 超跌反弹票（买入条件是 RSI/BIAS 深跌，如复星医药 RSI<30、中联重科、金山办公、珀莱雅、立讯等）——
//      买入时股价本就在 MA60 下方（这甚至是买入前提），若也套 MA60 会「刚买入就报已跌破」，
//      逻辑完全反了。这类票既不设硬止损，就诚实显示「未设」，靠超跌反弹本身离场，不造风控假象。
function stopInfo(r) {
  var cost = posCost(r.code), px = Number(r.price);
  var sp = Number((r.bt && r.bt.stop) || 0);
  var target, kind;
  if (sp > 0) { target = cost * (1 - sp / 100); kind = 'stop'; }
  else if (r.ma60 && /MA60/.test(r.buy_rule || '')) { target = Number(r.ma60); kind = 'ma60'; }
  else return null;
  var dist = (target / px - 1) * 100;        // 负 = 还要跌才到
  return { px: target, kind: kind, dist: dist, breached: dist > -0.05 };
}
function isBreached(r) { var s = stopInfo(r); return !!(hasCost(r) && s && s.breached); }

// 固定止盈（bt.tp，如浙能电力 +10%）：卖点 = 策略买点价×(1+tp%)，纯按规则算，
// 与用户填的成本价（持股）无关，前后端同口径。无买点价返回 null。
function tpInfo(r) {
  var tp = Number((r.bt && r.bt.tp) || 0);
  var base = Number(r.buy), px = Number(r.price);
  if (!(tp > 0) || !(base > 0) || !(px > 0)) return null;
  var target = base * (1 + tp / 100);
  var dist = (target / px - 1) * 100;            // 负 = 还要涨才到
  return { px: target, tp: tp, base: base, dist: dist, hit: dist < 0.05 };
}
function effSellPx(r) { var t = tpInfo(r); return t ? t.px : (r.sell || null); }

// 持仓组内排序：跌破止损最急 → 已触发卖出 → 越接近卖点越靠前
function cmpHeld(a, b) {
  var ba = isBreached(a) ? 1 : 0, bb = isBreached(b) ? 1 : 0;
  if (ba !== bb) return bb - ba;
  var sa = a.status === 'sell' ? 1 : 0, sb = b.status === 'sell' ? 1 : 0;
  if (sa !== sb) return sb - sa;
  return (Number(b.gap_sell) || 0) - (Number(a.gap_sell) || 0);
}

// 第 5 列：未持仓 → 买点 + 距买点；持仓 → 止损价 + 距止损（不再出现买入价）
// 夹逼区间为空（年线在上、超跌价在下）时没有买点，但年线下界仍有意义：
// 它告诉你「至少要站上哪个价」，比一个光秃秃的「—」有用
function buyCellHtml(r) {
  // 买点只按策略规则显示，与是否持股（填成本价）无关；止损另在持仓信息条显示。
  // 连跌天数是状态条件：未够天数显示进度，够了才给当日收盘参考价。
  if (r.streak_need !== null && r.streak_need !== undefined) {
    if (r.streak_need > 0) return '<span class="dim">连跌 ' + r.streak + ' 天 · 还差 ' + r.streak_need + ' 天</span>';
    return fmt(r.buy, pdec(r)) + '<i class="gap pos">连跌 ' + r.streak + ' 天</i>';
  }
  if (r.nowin) {
    // 现价已在年线上时，「≥下界」不是买点而是「跌到这里就破线」，不显示数字
    const above = r.buy_lo && r.price && Number(r.price) >= Number(r.buy_lo);
    if (r.buy_lo && !above) return '<span class="dim">≥' + fmt(r.buy_lo, pdec(r)) + '</span>' + gapBuyHtml(r);
    return '<span class="dim">—</span>' + gapBuyHtml(r);
  }
  return fmt(r.buy, pdec(r)) + gapBuyHtml(r);
}

// 卖点列：持仓时加「卖出」标签并加粗，未持仓保持原样
// 跟踪止盈的票空仓时没有峰值，也就没有卖点，别拿一个 0 或 — 糊过去
// 动态卖点（selldyn，如「收盘站上 MA60」）在数字后挂一条线名：它每天随均线滚动，
// 不是固定的止盈价，不标出来用户会当成「挂单 4.95 卖」。
function sellCellHtml(r) {
  // 卖点价格始终按规则算出并显示（淡显作参考）；卖出提醒只在持股时出现。
  const tp = tpInfo(r);
  const px = tp ? tp.px : (r.sell ? Number(r.sell) : null);
  if (px === null) {
    if (r.trail) return '<span class="dim">—</span><i class="gap">按规则当前无峰值</i>';
    return '<span class="dim">—</span>';
  }
  const dyn = r.selldyn ? '<i class="gap dyn" title="卖点 = ' + r.selldyn +
    ' 当日值，逐日滚动，不是固定价">' + r.selldyn + '</i>' : '';
  // 数字与线名同排（.px2 是 flex column，直接排会各占一行、把「已超 x%」挤到第三行）
  const num = '<span class="sellnum">' + fmt(px, pdec(r)) + dyn + '</span>';
  // 没持股：只淡显价格作规则参考，不给「卖出/止盈」标签，也不给「已超/该卖/还需涨」提示语。
  if (!hasCost(r)) {
    return '<span class="dimref" title="填入成本价后显示卖出提醒">' + num + '</span>';
  }
  // 持股：完整卖出提醒。
  if (tp) {
    const tip = tp.hit ? '价格已到，该止盈' : '还需涨 ' + Math.abs(tp.dist).toFixed(1) + '%';
    return '<span class="mini-row"><i class="mini m-sell">止盈</i><b>' +
      fmt(tp.px, pdec(r)) + '</b></span><i class="gap near">' + tip + '</i>';
  }
  return '<span class="mini-row"><i class="mini m-sell">卖出</i>' + num +
    '</span>' + gapSellHtml(r);
}

function posInner(r) {
  var cost = posCost(r.code);
  if (!cost || !r.price) return '';
  var px = Number(r.price);
  var pnl = (px / cost - 1) * 100;
  var tp = tpInfo(r);
  var sellPx = tp ? tp.px : (r.sell ? Number(r.sell) : null);
  // 距卖点与卖点列共用 gap_sell 口径（后端 gap()：以卖点为分母，正=已超卖点），
  // 否则同一屏会出现「还需涨 3.6%」和「还需涨 3.8%」两个数字
  // 相对成本止盈（tp）的卖点前端现算：gap 口径与 tpInfo.dist 一致（以现价为分母），
  // 正=已超卖点、负=还需涨。这样卖点列和信息条的「还需涨 x%」是同一个数。
  var gSell = tp ? Math.round(-tp.dist * 10) / 10
    : ((r.gap_sell === null || r.gap_sell === undefined) ? null : Number(r.gap_sell));
  var sellTip = (gSell === null || !isFinite(gSell)) ? ''
    : (gSell > 0.05 ? '价格已到，该卖'
       : (gSell > -0.05 ? '正好触价' : '还需涨 ' + Math.abs(gSell).toFixed(1) + '%'));
  var s = stopInfo(r);
  var soldOut = gSell !== null && gSell > 0.05;
  var sellEm = sellPx ? sellTip : (r.trail ? '按规则无峰值' : '');
  var sellLabel = tp ? ('止盈+' + tp.tp + '%') : '卖出';
  var out = [];

  // 第一行：卖出价、止损价两个放大色块 + 醒目提示
  out.push('<span class="posline-top">' +
    '<span class="kpi k-sell' + (soldOut ? ' hit' : '') + '"' +
    (r.selldyn ? ' title="卖点 = ' + r.selldyn + ' 当日值，逐日滚动，不是固定价"' : '') +
    '><i>' + sellLabel + (r.selldyn ? '·' + r.selldyn : '') + '</i><b>' +
    (sellPx ? fmt(sellPx, pdec(r)) : '—') + '</b>' + (sellEm ? '<em>' + sellEm + '</em>' : '') + '</span>' +
    '<span class="kpi k-stop' + (s && s.breached ? ' breach' : '') + '"><i>' +
    (s && s.kind === 'ma60' ? '风控' : '止损') + '</i><b>' + (s ? fmt(s.px, pdec(r)) : '未设') + '</b>' +
    (s ? '<em>' + (s.breached ? '已跌破，按纪律走' : '再跌 ' + Math.abs(s.dist).toFixed(1) + '%') + '</em>'
       : '<em>该策略未设</em>') + '</span>' +
    (s && s.breached ? '<span class="warn">已跌破止损价，按纪律离场</span>'
       : (soldOut ? '<span class="warn sell">价格已到卖点，可考虑分批了结</span>' : '')) +
    '</span>');

  // 第二行：只留成本（附一个相对成本的涨跌做参照，不算金额、不要股数）
  var signPct = function (v) {
    return (v > 0.05 ? '+' : (v < -0.05 ? '−' : '')) + Math.abs(v).toFixed(1) + '%';
  };
  out.push('<span class="posline-bot">' +
    '<span class="posmeta">成本 <b>' + fmt(cost, pdec(r)) + '</b> · 较成本 ' +
    '<b class="' + (pnl > 0.05 ? 'up' : (pnl < -0.05 ? 'down' : '')) + '">' + signPct(pnl) + '</b></span>' +
    '<span class="posact">' +
    '<button type="button" class="clrrow" data-code="' + r.code + '">清空持仓</button>' +
    '</span></span>');
  return out.join('');
}

// 替换本行信息条后把焦点与光标还回原输入框，避免输入被打断
function updateRowLive(r, row, code) {
  var ae = document.activeElement, sPos = null, ePos = null;
  if (ae && ae.dataset && ae.dataset.code === code) {
    try { sPos = ae.selectionStart; ePos = ae.selectionEnd; } catch (e) {}
  }
  var line = row.querySelector('.posline');
  if (line) line.innerHTML = posInner(r);
  var bc = row.querySelector('.buycol');
  if (bc) bc.innerHTML = buyCellHtml(r);
  var sc = row.querySelector('.sellcol');
  if (sc) sc.innerHTML = sellCellHtml(r);
  row.classList.toggle('held', hasCost(r));
  row.classList.toggle('breached', isBreached(r));
  var nl = row.querySelector('.pin[data-code="' + code + '"]');
  if (nl) { try { nl.focus(); if (sPos !== null) nl.setSelectionRange(sPos, ePos); } catch (e) {} }
}

// 持仓状态变了要整页重绘才能归组；重绘后同样把焦点还回去
function renderKeepFocus(code) {
  var ae = document.activeElement, sPos = null, ePos = null;
  if (ae && ae.dataset && ae.dataset.code === code) {
    try { sPos = ae.selectionStart; ePos = ae.selectionEnd; } catch (e) {}
  }
  render();
  var nl = document.querySelector('.pin[data-code="' + code + '"]');
  if (nl) { try { nl.focus(); if (sPos !== null) nl.setSelectionRange(sPos, ePos); } catch (e) {} }
}

// 输入成本价即算：只改这一行的信息条，不重绘整页——否则输入框会丢焦点
function onPosInput(e) {
  var el = e.target;
  if (!el || !el.classList || !el.dataset) return;
  if (!el.classList.contains('pin')) return;
  var code = el.dataset.code;
  var r = ROWREF[code];
  if (!code || !r) return;
  var v = parseFloat(String(el.value).replace(/[^\d.]/g, ''));
  if (!(v > 0)) v = 0;
  var wasHeld = hasCost(r);
  if (v > 0) POS[code] = { cost: v }; else delete POS[code];
  savePos();
  if (hasCost(r) !== wasHeld) { renderKeepFocus(code); return; }
  var row = el.closest ? el.closest('.row') : null;
  if (row) updateRowLive(r, row, code);
}
document.addEventListener('input', onPosInput);

// 一键清空：行内按钮清一只，分组右侧按钮清全部
document.addEventListener('click', function (e) {
  var t = e.target;
  if (!t || !t.classList || !t.dataset) return;
  if (t.classList.contains('clrrow')) {
    var code = t.dataset.code;
    var nm = ROWREF[code] ? ROWREF[code].name : code;
    delete POS[code]; savePos();
    renderKeepFocus(code);
    toast('已清空 ' + nm + ' 的持仓');
  } else if (t.classList.contains('clrall')) {
    var n = Object.keys(POS).length;
    if (!n) { toast('当前没有持仓'); return; }
    POS = {}; savePos(); render();
    toast('已清空 ' + n + ' 只持仓');
  }
});

function render() {
  const D = DATA;
  if (!D || !D.slots) return;

  document.getElementById('date').textContent = D.date || '';
  const m = D.market || {};
  document.getElementById('mktBadge').innerHTML =
    '<span class="badge ' + (m.bull ? 'bull' : 'bear') + '">' +
    (m.bull ? '大盘多头' : '大盘空头') + '</span>';
  document.getElementById('idx').textContent =
    '沪深300 ' + fmt(m.idx, 1) + ' · MA60 ' + fmt(m.ma60, 1);
  document.getElementById('upd').textContent = LIVE_AT
    ? ('实时 ' + LIVE_AT.slice(8, 10) + ':' + LIVE_AT.slice(10, 12) +
       ':' + LIVE_AT.slice(12, 14) + '　基准 ' + (D.updated || '—'))
    : (D.updated ? '更新 ' + D.updated : '');

  // 只有一个入口：快照为基准，点「更新」按实时价重算。
  // 不再摆「15:05 / 实时」两个 tab——档位是排程细节，用户只看数据新不新。
  const tabs = document.getElementById('tabs');
  tabs.innerHTML = '<div class="tab tab-live' + (REFRESHING ? ' busy' : '') +
    '" id="btnLive">' + (REFRESHING ? '刷新中…' : '更新') + '</div>';
  const btn = document.getElementById('btnLive');
  if (btn) btn.onclick = refreshLive;

  const slot = viewSlot();
  if (!slot) {
    document.getElementById('list').innerHTML =
      '<div class="card"><div class="sep">还没有数据，点「更新」按实时价算一次</div></div>';
    return;
  }

  // 计数按规则信号统计，与是否持股无关
  const cc = { buy: 0, sell: 0, wait: 0 };
  slot.rows.forEach(function (r) { const s = effStatus(r); cc[s] = (cc[s] || 0) + 1; });
  const hitN = (cc.buy || 0) + (cc.sell || 0);
  // 时间戳只说「几点抓的」，不报档位名和延迟分钟数
  let stamp = '';
  if (D.date && D.date !== TODAY) {
    stamp = D.date + ' 收盘';
  } else if (slot.live) {
    stamp = slot.ts ? '实时 ' + slot.ts : '实时重算';
  } else if (slot.ts) {
    stamp = slot.ts + ' 抓取';
  }

  const sorted = sortRows(slot.rows);
  const heldRows = sorted.filter(hasCost).sort(cmpHeld);
  const rows = heldRows.concat(sorted.filter(function (r) { return !hasCost(r); }));

  const tagOf = r => {
    const st = effStatus(r);
    if (st === 'sell') return '<span class="tag t-sell">卖出</span>';
    if (st === 'held') return '<span class="tag t-held">持仓</span>';
    if (st === 'buy') return '<span class="tag t-buy">买入</span>';
    return '<span class="tag t-wait">等待</span>' +
      (r.blocked ? '<span class="tag t-blk">' + r.blocked + '</span>' : '');
  };

  let html =
    '<div class="card">' +
    '<div class="bar"><div class="barl">' +
    '<span>买入 <b class="c-buy">' + (cc.buy || 0) + '</b></span>' +
    '<span>卖出 <b class="c-sell">' + (cc.sell || 0) + '</b></span>' +
    '<span>等待 <b class="c-wait">' + (cc.wait || 0) + '</b></span>' +
    '<span>持仓 <b class="c-held">' + heldRows.length + '</b></span>' +
    '</div><div class="barr">' + (stamp ? stamp + ' · ' : '') + '共 ' + slot.rows.length + ' 只' +
    (hitN ? ' · 触发 ' + hitN : '') + '</div></div>' +
    '<div class="row hd">' +
    '<div>名称</div><div>现价</div><div class="hide-m">RSI14</div><div class="hide-m">BIAS6</div>' +
    '<div>买点 / 止损</div><div class="hide-m">卖点</div><div>信号</div><div>持仓</div></div>';

  let lastKey = null;
  const grpCnt = {};
  rows.forEach(r => { if (!hasCost(r)) { const s = effStatus(r); grpCnt[s] = (grpCnt[s] || 0) + 1; } });
  ROWREF = {};
  rows.forEach(r => {
    ROWREF[r.code] = r;
    const held = hasCost(r);
    const st = effStatus(r);
    const key = held ? 'held' : st;
    if (key !== lastKey) {
      if (held) {
        html += '<div class="sep s-held">我的持仓 <span class="cnt">· ' + heldRows.length + ' 只</span>' +
          '<button type="button" class="clrall">清空全部</button></div>';
      } else {
        const t = { buy: '买入触发', sell: '卖出触发', wait: '其余观察' }[st];
        html += '<div class="sep s-' + st + '">' + t +
          ' <span class="cnt">· ' + (grpCnt[st] || 0) + ' 只</span></div>';
      }
      lastKey = key;
    }
    html +=
      '<div class="row s-' + st + (held ? ' held' : '') +
      (isBreached(r) ? ' breached' : '') + '">' +
      '<div class="name">' + r.name + '<span class="code">' + r.code + '</span></div>' +
      '<div class="px">' + fmt(r.price, pdec(r)) + '</div>' +
      '<div class="num hide-m">' + fmt(r.rsi, 1) + '</div>' +
      '<div class="num hide-m ' + (r.bias6 > 0 ? 'up' : 'down') + '">' +
      (r.bias6 > 0 ? '+' : '') + fmt(r.bias6, 2) + '%</div>' +
      '<div class="px2 buycol">' + buyCellHtml(r) + '</div>' +
      '<div class="px2 hide-m sellcol">' + sellCellHtml(r) + '</div>' +
      '<div class="sg">' + tagOf(r) + '</div>' +
      '<div class="pcell"><input class="pin" inputmode="decimal" autocomplete="off" ' +
      'data-code="' + r.code + '" placeholder="成本" value="' +
      (posCost(r.code) ? posCost(r.code) : '') + '"></div>' +
      '<div class="posline">' + posInner(r) + '</div>' +
      '<div class="rule">买 ' + r.buy_rule + ' ｜ 卖 ' + r.sell_rule +
      (r.bt ? ' ｜ ' + btText(r.bt) : '') + ma250Text(r) + trailText(r) + dynText(r) +
      (r.bt && r.bt.mkt === 'bear' ? ' ｜ 仅大盘空头（HS300&lt;MA60）时有效'
        : (r.bt && r.bt.mkt ? ' ｜ 仅大盘多头时有效' : '')) +
      (r.fq === 'qfq' ? ' ｜ <span class="nw">前复权口径</span>'
        : (r.fq === 'raw' && r.bt && r.bt.qfq
           ? ' ｜ <span class="warn">复权源暂不可用，按不复权计（除息窗口内 RSI 可能失真）</span>'
           : '')) + '</div>' +
      '</div>';
  });

  html += '</div>';
  document.getElementById('list').innerHTML = html;
}

// 点「更新」：拉实时报价 → 浏览器本地重算 → 立刻重绘（约 1 秒）
// 不再依赖 GitHub Actions：那条链路要 2 分钟，且 cron 还会排队延迟
async function refreshLive(opts) {
  if (REFRESHING) return;
  const silent = !!(opts && opts.silent);
  REFRESHING = true;
  render();

  // 配了 Worker 就顺带触发一次 Actions 归档，不阻塞、失败也不影响
  if (WORKER_URL) fetch(WORKER_URL, { method: 'POST' }).catch(function () {});

  try {
    // 基准永远取最新的那份快照，别被过期的 live 档带跑
    const base = baseSlot();
    const rows0 = (base && base.rows) || [];
    if (!rows0.length) throw new Error('没有基准数据');
    const usable = rows0.filter(function (r) { return r.hist && r.hist.length >= 20; });
    if (!usable.length) throw new Error('数据没有历史序列，等下一次定时任务');

    const syms = usable.map(function (r) {
      return r.sym || ((/^[65]/.test(r.code)) ? 'sh' : 'sz') + r.code;
    });
    const q = await fetchQuotes(syms.concat(['sh000300']));
    if (!Object.keys(q).length) throw new Error('报价接口返回空');

    // 大盘多空（沪深300 实时价 vs 重算后的 MA60）
    let bull = DATA.market ? !!DATA.market.bull : true;
    const mk = base.mkt, qi = q['sh000300'];
    if (mk && mk.closes && mk.closes.length >= 60 && qi) {
      const mc = mk.closes.slice();
      if (mk.date === TODAY) mc[mc.length - 1] = qi.price; else mc.push(qi.price);
      const m60 = _avg(mc.slice(-60));
      bull = qi.price > m60;
      DATA.market = { idx: Number(qi.price.toFixed(1)), ma60: Number(m60.toFixed(1)), bull: bull };
    }

    const out = [];
    let ok = 0, stale = 0;
    rows0.forEach(function (r) {
      const quote = q[r.sym];
      if (!quote) { out.push(r); return; }
      const nr = recalcRow(r, quote.price, bull, quote.high);
      if (nr) {
        out.push(nr); ok++;
        if (quote.t) LAST_TS = quote.t;
      } else { out.push(r); stale++; }
    });
    if (!ok) throw new Error('全部未能重算');

    const counts = { buy: 0, sell: 0, wait: 0 };
    out.forEach(function (r) { counts[r.status] = (counts[r.status] || 0) + 1; });

    const ts = LAST_TS.length >= 12
      ? LAST_TS.slice(8, 10) + ':' + LAST_TS.slice(10, 12) : '';
    DATA.slots.live = {
      ts: ts, label: '实时', rows: out, counts: counts, mkt: mk,
      live: true, late: false, note: '', final: false,
    };
    LIVE_AT = LAST_TS;
    LIVE_STALE = stale;
    CUR = 'live';
    if (!silent) {
      toast(stale ? (ok + ' 只已重算，' + stale + ' 只基准过旧未重算')
                  : ('已按 ' + (ts || '实时') + ' 报价重算 ' + ok + ' 只'));
    }
  } catch (e) {
    REFRESHING = false;
    await pullLatest();
    render();
    if (!silent) toast('取实时价失败：' + ((e && e.message) ? e.message : '网络异常'));
    return;
  }
  REFRESHING = false;
  render();
}

async function pullLatest() {
  try {
    const r = await fetch('./data.json?t=' + Date.now(), { cache: 'no-store' });
    if (r.ok) { DATA = await r.json(); LIVE_AT = ''; CUR = 'base'; }   // 退回快照，清掉实时标记
  } catch (e) { /* 保留旧数据 */ }
}

// 当前北京时间的「语义」坐标：拿 getHours/getDay 读出来就是北京时间
function cnNow() {
  return new Date(Date.now() + (d_off() + 480) * 60000);
}
function d_off() { return new Date().getTimezoneOffset(); }

// 是否在连续竞价时段（9:30-11:30 / 13:00-15:00，周一至周五）
// 集合竞价 9:15-9:25 和尾盘 14:57-15:00 不单独处理：前者没有连续成交价，
// 后者只剩 3 分钟，刷新一次纯属浪费请求。
function isTradingTime() {
  const d = cnNow();
  const wd = d.getDay(), hm = d.getHours() * 60 + d.getMinutes();
  return wd >= 1 && wd <= 5 && ((hm >= 570 && hm <= 690) || (hm >= 780 && hm <= 900));
}

// 距下一段连续竞价开盘还有多少分钟（非交易时段用来显示提示）
function minsToOpen() {
  const d = cnNow();
  const wd = d.getDay(), hm = d.getHours() * 60 + d.getMinutes();
  if (wd >= 1 && wd <= 5) {
    if (hm < 570) return 570 - hm;              // 今日 9:30
    if (hm >= 690 && hm < 780) return 780 - hm; // 今日 13:00
  }
  let add = 1;                                   // 跨到下一个工作日 9:30
  while (true) {
    const nd = (wd + add) % 7;
    if (nd >= 1 && nd <= 5) break;
    add++;
  }
  return add * 1440 + 570 - hm;
}

// 视图默认看快照（定时任务写下的那一份）；交易时段打开会自动重算成实时视图
CUR = 'base';
render();

// 交易时段打开页面：立刻按实时价重算一次，省得每次都要手点。
// 不必判断快照里有没有 live 档——baseSlot() 会自己找最新的那份。
if (isTradingTime()) {
  setTimeout(function () {
    refreshLive({ silent: true });
    AUTO_NEXT = Date.now() + AUTO_MS;   // 首次刷新后重新起算 10 分钟
  }, 700);
}

/* ================== 自动刷新（仅 A 股交易时段，10 分钟一次） ==================
 * 只在浏览器里算：拉实时报价 → 本地重算 → 重绘。
 * 不写 data.json、不产生 git 提交、不推送——这三件事都留给 15:05 的收盘档。
 *
 * 时间口径：只在 9:30-11:30 / 13:00-15:00（工作日）刷新，其余时间一个请求都不发：
 *   · 收盘后、午休、周末、节假日打开页面 → 只显示 data.json 里最近的收盘档，不轮询
 *   · 非交易时段定时器降到 30 秒一次，纯粹是等开盘那一刻，不碰网络
 *   · 从非交易时段跨进交易时段（开盘 / 午休结束）→ 立刻补刷一次，不等 10 分钟
 *
 * 为什么不交给 GitHub Actions 每 10 分钟跑一次：cron 最小间隔 5 分钟且常延迟
 * 5～40 分钟，排 10 分钟会得到一堆陈旧数据，还每次 commit 一遍。
 */
var AUTO_MS = 10 * 60 * 1000;
var AUTO_IDLE_MS = 30 * 1000;
var AUTO_KEY = 'sig_auto_v1';
var AUTO_ON = true;
try { AUTO_ON = localStorage.getItem(AUTO_KEY) !== '0'; } catch (e) {}
var AUTO_NEXT = isTradingTime() ? Date.now() + AUTO_MS : 0;
var AUTO_TMR = null;
var AUTO_TXT = '';

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

// 非交易时段的提示：尽量说清「什么时候会自己动」
function idleText() {
  const m = minsToOpen();
  if (m <= 90) return '↻ 仅交易时段 · ' + m + ' 分钟后开盘';
  const d = cnNow();
  const total = d.getHours() * 60 + d.getMinutes() + m;
  const shift = Math.floor(total / 1440);
  const hh = Math.floor((total % 1440) / 60), mi = total % 60;
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const day = shift === 0 ? '今日'
            : shift === 1 ? '明日'
            : WEEK[(d.getDay() + shift) % 7];
  return '↻ 仅交易时段 · ' + day + ' ' + hh + ':' + pad2(mi) + ' 开盘';
}

function autoText() {
  if (!AUTO_ON) return '↻ 自动刷新已关';
  if (!isTradingTime()) return idleText();
  var left = Math.max(0, Math.round((AUTO_NEXT - Date.now()) / 1000));
  return '↻ 10 分钟自动 · 下次 ' + Math.floor(left / 60) + ':' + pad2(left % 60);
}

function paintAuto(force) {
  var el = document.getElementById('autoBtn');
  if (!el) return;
  var t = autoText();
  el.className = 'auto' + (AUTO_ON ? '' : ' off') + (isTradingTime() ? '' : ' idle');
  el.title = AUTO_ON ? 'A 股交易时段内每 10 分钟自动刷新一次，点击可关闭' : '已关闭，点击重新开启';
  if (!force && t === AUTO_TXT) return;      // 文案没变就不碰 DOM，避免每秒触发重排
  AUTO_TXT = t;
  el.textContent = t;
}

var WAS_TRADING = isTradingTime();

// 交易时段 1 秒一跳（只为走倒计时），非交易时段 30 秒一跳（只为等开盘）
function scheduleTick() {
  if (AUTO_TMR) { clearTimeout(AUTO_TMR); AUTO_TMR = null; }
  if (!AUTO_ON) return;                      // 关掉就彻底不排队，点开时再起
  AUTO_TMR = setTimeout(autoTick, isTradingTime() ? 1000 : AUTO_IDLE_MS);
}

function autoTick() {
  var trading = isTradingTime();
  // 午休结束 / 隔夜开盘：页面一直开着也要立刻刷一次，不能傻等下一个 10 分钟
  if (trading && !WAS_TRADING) {
    AUTO_NEXT = Date.now() + AUTO_MS;        // 先排下一次，避免刷新耗时导致连环触发
    refreshLive({ silent: true });
  }
  WAS_TRADING = trading;
  if (!trading) {
    AUTO_NEXT = 0;                           // 收盘即清空倒计时，下一个交易日重排
  } else {
    if (!AUTO_NEXT) AUTO_NEXT = Date.now() + AUTO_MS;
    if (Date.now() >= AUTO_NEXT) {
      AUTO_NEXT = Date.now() + AUTO_MS;
      refreshLive({ silent: true });
    }
  }
  paintAuto();
  scheduleTick();
}

// 后台标签的定时器会被浏览器节流（Chrome 可低到 1 分钟一次甚至更久），
// 切回前台时如果已经过期，立刻补一次，别让用户盯着一张过期的表
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState !== 'visible') return;
  if (!AUTO_ON) { paintAuto(true); return; }
  var trading = isTradingTime();
  if (trading) {
    if (!AUTO_NEXT || Date.now() >= AUTO_NEXT) refreshLive({ silent: true });
    AUTO_NEXT = Date.now() + AUTO_MS;
  } else {
    AUTO_NEXT = 0;
  }
  WAS_TRADING = trading;
  paintAuto(true);
  scheduleTick();
});

// 点标签切换开/关，选择记在 localStorage
document.addEventListener('click', function (e) {
  var el = e.target;
  if (!el || el.id !== 'autoBtn') return;
  AUTO_ON = !AUTO_ON;
  try { localStorage.setItem(AUTO_KEY, AUTO_ON ? '1' : '0'); } catch (er) {}
  AUTO_NEXT = (AUTO_ON && isTradingTime()) ? Date.now() + AUTO_MS : 0;
  paintAuto(true);
  if (AUTO_ON && isTradingTime()) refreshLive({ silent: true });
  scheduleTick();
});

paintAuto(true);
scheduleTick();
