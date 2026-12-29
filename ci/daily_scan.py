# -*- coding: utf-8 -*-
"""每日急跌稳股筛选（核心+高股息版）：腾讯实时快照 -> 急跌候选 -> 前复权日线算指标
-> 只保留「核心双超卖 + 股息率>4%」-> 输出 scan_data.json（含交易日历，供页面做20日卖出提醒）"""
import requests, re, time, json, warnings, os, sys
import pandas as pd, numpy as np
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import Counter
import akshare as ak
warnings.filterwarnings('ignore')

def _ak(name, *a, **kw):
    """兼容 akshare 新旧版本接口改名"""
    fn = getattr(ak, name, None)
    if fn is None:
        alias = {'stock_zh_a_spot':'stock_zh_a_spot_sina',
                 'stock_zh_a_daily':'stock_zh_a_daily'}.get(name)
        fn = getattr(ak, alias, None)
    if fn is None:
        raise AttributeError('akshare 无接口: '+name)
    return fn(*a, **kw)

ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE=ROOT
CACHE=os.path.join(ROOT,'.scan_cache'); os.makedirs(CACHE,exist_ok=True)

# 1. 拉全A快照（腾讯批量）
def sym(code):
    if code.startswith(('60','68','9')) : return 'sh'+code
    if code.startswith(('00','30','2')): return 'sz'+code
    if code.startswith(('8','4')): return 'bj'+code
    return 'sh'+code

def fetch_snap(codes):
    out={}; dates=[]
    for k in range(0,len(codes),80):
        batch=codes[k:k+80]
        url='http://qt.gtimg.cn/q='+','.join(sym(c) for c in batch)
        try:
            r=requests.get(url,timeout=15); r.encoding='gbk'
            for line in r.text.strip().split(';'):
                if '="' not in line: continue
                f=line.split('"')[1].split('~')
                if len(f)<35: continue
                code=f[2]
                try: price=float(f[3]); chg=float(f[32]); name=f[1]
                except: continue
                if price<=0: continue
                try: pe=float(f[39])   # 滚动市盈率(TTM)
                except: pe=None
                ts=str(f[30]) if len(f)>30 else ''
                if len(ts)>=8 and ts[:8].isdigit():
                    dates.append(ts[:4]+'-'+ts[4:6]+'-'+ts[6:8])
                out[code]=dict(name=name,price=price,chg=chg,pe=pe)
        except Exception as e:
            pass
    snap_date=Counter(dates).most_common(1)[0][0] if dates else None
    return out, snap_date

# 全A代码列表（优先用仓库内置种子文件）
def all_codes():
    seed=os.path.join(ROOT,'codes_seed.json')
    if os.path.exists(seed):
        try:
            codes=json.load(open(seed))
            if len(codes)>4000: return codes
        except: pass
    f=os.path.join(ROOT,'.scan_codes.json')
    if os.path.exists(f):
        try: return json.load(open(f))
        except: pass
    df=_ak("stock_zh_a_spot")
    codes=[re.sub(r'[^0-9]','',str(c))[-6:] for c in df['代码'].tolist()]
    json.dump(codes,open(f,'w')); return codes

codes=all_codes()
print('全A代码数',len(codes))
t=time.time()
if os.path.exists('/tmp/snap_cache.json'):
    _c=json.load(open('/tmp/snap_cache.json'))
    snap, snap_date = (_c['snap'], _c.get('date')) if isinstance(_c,dict) and 'snap' in _c else (_c, None)
    print('快照缓存',len(snap))
else:
    snap, snap_date=fetch_snap(codes)
    json.dump(dict(snap=snap,date=snap_date),open('/tmp/snap_cache.json','w'),ensure_ascii=False)
if not snap_date:
    import datetime as _dt
    snap_date=_dt.datetime.now(_dt.timezone(_dt.timedelta(hours=8))).strftime('%Y-%m-%d')
print('快照获取',len(snap),'数据日期',snap_date,'耗时%.1fs'%(time.time()-t))
# 急跌候选：当日跌<=-2.5%（放宽一点，3日累计在日线里再算）
cand=[c for c,v in snap.items() if v['chg']<=-2.5]
print('当日跌超2.5%候选',len(cand))

# 2. 拉候选前复权日线（新浪），带缓存
def get_hist(code):
    f=CACHE+'/'+code+'.pkl'
    if os.path.exists(f):
        try: return pd.read_pickle(f)
        except: pass
    for attempt in range(3):
        try:
            df=_ak("stock_zh_a_daily",symbol=sym(code),adjust="qfq")
            if df is not None and len(df)>=300:
                df.to_pickle(f); return df
        except: pass
        time.sleep(0.6*(attempt+1))
    return None

t=time.time()
hists={}
with ThreadPoolExecutor(max_workers=16) as ex:
    futs={ex.submit(get_hist,c):c for c in cand}
    for fu in as_completed(futs):
        c=futs[fu]; d=fu.result()
        if d is not None: hists[c]=d
print('日线获取',len(hists),'耗时%.1fs'%(time.time()-t))
# 日线新鲜度：取候选日线最后一天的众数。收盘后日线接口落地有延迟
# （实测 15:17 档抓到的日线仍是前一交易日），此时指标全用旧日线计算，
# 数据日期虽是今日但内容失真。写入 bar_date 供搭车兜底判断是否需补跑。
_bd=[]
for _df in hists.values():
    try: _bd.append(str(pd.Timestamp(_df['date'].iloc[-1]))[:10])
    except Exception: pass
bar_date=Counter(_bd).most_common(1)[0][0] if _bd else None
print('日线最后一天(众数)',bar_date,'快照日',snap_date,'新鲜' if bar_date==snap_date else '滞后')

# 3. 算指标 + 筛选
def inds(df):
    s=df['close']; c=s.values; h=df['high'].values; l=df['low'].values
    v=df['volume'].values.astype(float)
    ma6=s.rolling(6).mean().values; ma20=s.rolling(20).mean().values; ma60=s.rolling(60).mean().values
    bias6=(c-ma6)/ma6*100; bias20=(c-ma20)/ma20*100; dev60=(c-ma60)/ma60*100
    d=s.diff(); g=d.clip(lower=0); ls=-d.clip(upper=0)
    rsi14=(100-100/(1+g.ewm(alpha=1/14,adjust=False).mean()/ls.ewm(alpha=1/14,adjust=False).mean())).values
    rsi6=(100-100/(1+g.ewm(alpha=1/6,adjust=False).mean()/ls.ewm(alpha=1/6,adjust=False).mean())).values
    ll=pd.Series(l).rolling(9).min().values; hh=pd.Series(h).rolling(9).max().values
    k=pd.Series((c-ll)/(hh-ll+1e-12)*100).ewm(alpha=1/3,adjust=False).mean().values
    dd=pd.Series(k).ewm(alpha=1/3,adjust=False).mean().values; j=3*k-2*dd
    ret=s.pct_change().values*100; cum3=(s/s.shift(3)-1).values*100
    vma5=pd.Series(v).shift(1).rolling(5).mean().values
    vr=v/(vma5+1e-9)
    turncol='turnover' if 'turnover' in df.columns else None
    turn=df[turncol].values*100 if turncol else np.full(len(c),np.nan)
    span=h-l; shadow=np.where(span>1e-12,(np.minimum(df['open'].values,c)-l)/(span+1e-12),0)
    return dict(c=c,bias6=bias6,bias20=bias20,dev60=dev60,rsi14=rsi14,rsi6=rsi6,j=j,ret=ret,cum3=cum3,vr=vr,turn=turn,shadow=shadow,n=len(c))

# 口径：
#   急跌前提：当日跌幅<=-3% 或 3日累计<=-8%
#   核心双超卖：BIAS6<=-8% 且 RSI14<=25（20日胜率约67%）
#   只关注：核心 且 股息率>4%（近12个月已实施现金分红/现价）——回测 11年 20日胜率79.8%、净均+11.2%
#   剔除 ST/*ST/退市 股
def _is_st(name):
    n=str(name).upper().replace(' ','')
    return ('ST' in n) or ('退' in n) or ('*' in n and 'ST' in n)

n_st=0; sharp_n=0
results=[]
for code,df in hists.items():
    d=inds(df); i=d['n']-1
    sharp = (d['ret'][i]<=-3) or (d['cum3'][i]<=-8)
    if not sharp: continue
    sharp_n+=1
    b6=d['bias6'][i]; r14=d['rsi14'][i]; r6=d['rsi6'][i]; j=d['j'][i]
    vr_i=d['vr'][i]
    core = (b6<=-8) and (r14<=25)
    if not core: continue
    name=snap[code]['name']
    if _is_st(name):
        n_st+=1; continue
    results.append(dict(code=code,name=name,price=snap[code]['price'],chg=snap[code]['chg'],
        pe=snap[code].get('pe'),
        bias6=round(b6,2),rsi14=round(r14,1),rsi6=round(r6,1),j=round(j,1),
        bias20=round(d['bias20'][i],2),dev60=round(d['dev60'][i],2),
        ret=round(d['ret'][i],2),cum3=round(d['cum3'][i],2),
        vr=round(d['vr'][i],2),turn=round(d['turn'][i],2) if not np.isnan(d['turn'][i]) else None,
        core=True, obs=False,
        add_J=bool(j<0), add_vol=bool(1.5<d['vr'][i]<=2.5), add_lowopen=bool(snap[code]['chg']<=-5)))
print('双超卖核心（已剔除ST %d 只）'%n_st, len(results))

# 3.5 股息率：近12个月已实施每股派息 / 现价（除息日滚动窗口，无未来函数）
import datetime as _dt
_ref=pd.Timestamp(snap_date)
_cutoff=_ref-pd.Timedelta(days=365)
def _divyield(r):
    # 主源：东财分红明细（现金分红-现金分红比例 = 每10股派息元数，含税）
    for _ in range(2):
        try:
            df=_ak("stock_fhps_detail_em",symbol=r['code'])
            if df is None or len(df)==0: return 0.0
            ex=pd.to_datetime(df['除权除息日'],errors='coerce')
            pay=pd.to_numeric(df['现金分红-现金分红比例'],errors='coerce').fillna(0.0)/10.0
            m=(ex>_cutoff)&(ex<=_ref)
            if '方案进度' in df.columns:
                m=m&(df['方案进度'].astype(str).str.contains('实施'))
            dps=float(pay[m].sum())
            return dps/r['price']*100 if r['price']>0 else 0.0
        except Exception:
            time.sleep(0.3)
    # 备源：新浪分红明细（2026-12 起该接口频繁返回 No tables found）
    for _ in range(2):
        try:
            df=_ak("stock_history_dividend_detail",symbol=r['code'],indicator="分红")
            if df is None or len(df)==0: return 0.0
            ex=pd.to_datetime(df['除权除息日'],errors='coerce')
            pay=pd.to_numeric(df['派息'],errors='coerce').fillna(0.0)/10.0
            m=(ex>_cutoff)&(ex<=_ref)
            if '进度' in df.columns:
                m=m&(df['进度'].astype(str)=='实施')
            dps=float(pay[m].sum())
            return dps/r['price']*100 if r['price']>0 else 0.0
        except Exception:
            time.sleep(0.3)
    return None

with ThreadPoolExecutor(max_workers=8) as ex:
    fu_map={ex.submit(_divyield,r):r for r in results}
    for fu in as_completed(fu_map):
        r=fu_map[fu]; v=fu.result()
        r['dv_raw']=v
        r['dv']=round(v,2) if v is not None else None
print('股息率计算完成', sum(1 for r in results if r.get('dv') is not None),'/',len(results))

# 3.6 只保留 核心 + 股息率>4%
core_n=len(results)
_ranked=sorted([r for r in results if r.get('dv_raw') is not None], key=lambda x:-x['dv_raw'])
core_top=[dict(code=r['code'],name=r['name'],dv=round(r['dv_raw'],2)) for r in _ranked[:3]]
keep=[r for r in results if r.get('dv_raw') is not None and r['dv_raw']>4.0]
for r in keep:
    r.pop('dv_raw',None)
    r['tier']='fine' if (r['add_J'] and r['add_vol']) else ('mid' if r['add_J'] else 'core')
keep.sort(key=lambda x:(x['tier']!='fine', x['tier']!='mid', x['bias6']))
results=keep
print('核心+股息>4%% 保留', len(results),'只（核心 %d 只）'%core_n)

# 4. 交易日历（截至数据日最近 140 个交易日，供页面计算“买入后第20个交易日”）
cal=[]
try:
    _cal=ak.tool_trade_date_hist_sina()
    _cal['d']=pd.to_datetime(_cal['trade_date']).dt.strftime('%Y-%m-%d')
    cal=[d for d in _cal['d'].tolist() if d<=snap_date][-140:]
except Exception as e:
    print('交易日历获取失败', str(e)[:60])
    for df in hists.values():
        try:
            cal=sorted(set(str(x)[:10] for x in df['date'].tolist()))
        except Exception: pass
    cal=[d for d in cal if d<=snap_date][-140:]
if not cal: cal=[snap_date]
print('交易日历', len(cal), cal[0], '~', cal[-1])

# 4.5 不回退守卫：定时任务常延迟到深夜/隔夜，若抓到的是旧快照，
#     绝不能让它把已更新的数据覆盖回旧日期（否则页面显示倒退）。
_out=os.path.join(ROOT,'scan_data.json')
try:
    _old=json.load(open(_out,encoding='utf-8')).get('date')
except Exception:
    _old=None
if _old and snap_date and snap_date < _old:
    print('守卫：本次快照日期 %s 早于现有数据 %s（隔夜/延迟快照），拒绝回退，不写入' % (snap_date,_old))
    sys.exit(0)

json.dump(dict(date=snap_date,bar_date=bar_date,total_scanned=len(snap),candidates=len(cand),sharp_n=sharp_n,
               core_n=core_n,dy4_n=len(results),cal=cal,core_top=core_top,
               rule='核心双超卖(BIAS6≤-8%且RSI14≤25) + 股息率>4%',
               results=results),
          open(_out,'w'),ensure_ascii=False,indent=1)
print('\n最终输出', len(results),'只：', ', '.join('%s(%s) dv=%.2f%%'%(r['name'],r['code'],r['dv']) for r in results))
print('今日核心双超卖',core_n,'只 → 股息率>4%',len(results),'只')
