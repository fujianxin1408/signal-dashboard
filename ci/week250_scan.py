# -*- coding: utf-8 -*-
"""每日筛选：连续3年股息率>4.5% 且 股价低于250周线(周K线250周均线)。
股票池=连续3年(2023/2024/2025年末滚动股息率均>4.5%)的69只高股息股(div45_3y_pool.json)；
前复权日线合成周线算MA250周；腾讯快照取现价/PE。
分层：本周新跌破(上周>=MA250 且 本周<MA250) / 持续低于。
"""
import requests, json, time, os, warnings, datetime as dt
import pandas as pd, numpy as np
import akshare as ak
from concurrent.futures import ThreadPoolExecutor, as_completed
warnings.filterwarnings('ignore')

def _ak(name,*a,**kw):
    fn=getattr(ak,name,None)
    if fn is None:
        alias={'stock_zh_a_daily':'stock_zh_a_daily'}.get(name)
        fn=getattr(ak,alias,None)
    if fn is None: raise AttributeError('akshare无接口:'+name)
    return fn(*a,**kw)

ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE=os.path.join(ROOT,'.week250_cache'); os.makedirs(CACHE,exist_ok=True)

def sym(code):
    if code.startswith(('60','68','9')): return 'sh'+code
    if code.startswith(('00','30','2')): return 'sz'+code
    if code.startswith(('8','4')): return 'bj'+code
    return 'sh'+code

# 1. 池
pool=json.load(open(os.path.join(ROOT,'div45_3y_pool.json')))
codes=list(pool.keys())
print('连续3年股息>4.5%池',len(codes),'只')

# 2. 腾讯快照(现价/涨跌/PE)
def fetch_snap():
    out={}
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
                try: pe=float(f[39])
                except: pe=None
                out[code]=dict(name=name,price=price,chg=chg,pe=pe)
        except Exception: pass
    return out
snap=fetch_snap()
print('快照',len(snap))

# 3. 日线(带缓存) -> 周线 -> MA250周
def get_weekly(code):
    f=os.path.join(CACHE,code+'.pkl')
    df=None
    if os.path.exists(f):
        try: df=pd.read_pickle(f)
        except: pass
    if df is None:
        for attempt in range(3):
            try:
                df=_ak('stock_zh_a_daily',symbol=sym(code),adjust='qfq')
                if df is not None and len(df)>=300:
                    df.to_pickle(f); break
            except Exception: pass
            time.sleep(0.5*(attempt+1))
        else: return None
    if df is None or len(df)<300: return None
    d=df.copy(); d['date']=pd.to_datetime(d['date'])
    w=d.set_index('date').sort_index().resample('W-FRI').agg(
        {'open':'first','close':'last','high':'max','low':'min'}).dropna()
    if len(w)<260: return None
    w.attrs['last_date']=str(d['date'].max().date())
    return w

t=time.time(); weeks={}
with ThreadPoolExecutor(max_workers=10) as ex:
    fu={ex.submit(get_weekly,c):c for c in codes}
    for f in as_completed(fu):
        c=fu[f]; w=f.result()
        if w is not None: weeks[c]=w
print('周线获取',len(weeks),'耗时%.1fs'%(time.time()-t))

# 4. 筛选
results=[]
for c,w in weeks.items():
    if c not in snap: continue
    s=pool[c]; q=snap[c]
    cl=w['close']
    ma250=cl.rolling(250).mean()
    last=float(cl.iloc[-1]); ma=float(ma250.iloc[-1])
    if not np.isfinite(ma) or ma<=0: continue
    dev=(last/ma-1)*100
    if dev>=0: continue   # 只要低于250周线的
    prev=float(cl.iloc[-2]); pma=float(ma250.iloc[-2])
    new_cross=bool(np.isfinite(pma) and prev>=pma and last<ma)
    # 已低于多少周
    below=cl<ma250
    nb=0
    for k in range(len(below)-1,-1,-1):
        if below.iloc[k]: nb+=1
        else: break
    results.append(dict(code=c,name=q['name'],
        price=round(q['price'],2),chg=round(q['chg'],2),pe=(round(q['pe'],1) if q['pe'] is not None else None),
        dv=s['dv'],dv3min=s.get('dv3min',s['dv']),dy3=s.get('dy3'),ma250w=round(ma,2),dev=round(dev,2),
        new_cross=new_cross,weeks_below=nb))

results.sort(key=lambda x:(not x['new_cross'],x['dev']))
today=max([w.attrs.get('last_date','') for w in weeks.values() if w.attrs.get('last_date')] or [dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime('%Y-%m-%d')])
json.dump(dict(date=today,pool_n=len(codes),snap_n=len(snap),week_n=len(weeks),
               results=results),open(os.path.join(ROOT,'week250_data.json'),'w'),ensure_ascii=False,indent=1)
print('\n低于250周线',len(results),'只；本周新跌破',sum(1 for r in results if r['new_cross']),'只')
for r in results[:12]:
    print(' ',r['code'],r['name'],'现价',r['price'],'MA250周',r['ma250w'],'低于',r['dev'],'%','股息',r['dv'],'新跌破' if r['new_cross'] else '持续%d周'%r['weeks_below'])
