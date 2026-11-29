#!/usr/bin/env python3
"""把 week250_data.json 内联进 week250_tpl.html，产出单文件 week250.html"""
import json, os, sys
HERE=os.path.dirname(os.path.abspath(__file__))
TPL=os.path.join(HERE,"week250_tpl.html")
OUT=os.path.join(HERE,"week250.html")
DATA=os.path.join(HERE,"week250_data.json")
def main():
    tpl=open(TPL,encoding="utf-8").read()
    obj=json.load(open(DATA,encoding="utf-8")) if os.path.exists(DATA) else {"date":"—","results":[]}
    snap=json.dumps(obj,ensure_ascii=False,separators=(",",":"))
    html=tpl.replace("__SCAN_DATA__",snap)
    open(OUT,"w",encoding="utf-8").write(html)
    fresh=sum(1 for r in obj.get("results",[]) if r.get("new_cross"))
    print("生成 week250.html %d 字节，日期 %s，低于250周线 %d 只(新跌破%d)"%(
        len(html.encode()),obj.get("date"),len(obj.get("results",[])),fresh))
if __name__=="__main__": sys.exit(main())
