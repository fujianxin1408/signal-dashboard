#!/usr/bin/env python3
"""把 data.json 内联进 index.html，产出单文件静态页（供 GitHub Pages）

附带「急跌稳股搭车兜底」：
GitHub Actions 的 schedule 是尽力而为，高峰期会延迟数小时甚至整天漏跑。
scan.yml 只有一个 cron 档位（北京16:30），一旦该档漏跑，当天急跌稳股模块就不更新。
signal.yml 档位多、每天总能跑几次，且每档都会执行本脚本，其后的「提交并推送」
步骤用的是 `git commit`（不带路径），会一并提交所有已暂存文件。
因此：收盘后若 scan_data.json 日期落后，就在这里补跑 daily_scan + build_scan，
并 git add 到暂存区，交给 signal.yml 的提交步骤统一 push。
"""
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
TPL = os.path.join(HERE, "tpl.html")
OUT = os.path.join(HERE, "index.html")
JS  = os.path.join(HERE, "page.js")
DATA = os.path.join(HERE, "data.json")


def boost_scan():
    """收盘后补齐急跌稳股数据（仅 GitHub Actions 环境生效），随 signal.yml 一并提交

    新鲜度判定不只看日期：收盘后日线接口落地有延迟（实测 15:17 档抓到的日线
    仍是前一交易日），此时 BIAS6/RSI14 等指标全用旧日线算，数据日期虽是今日
    但内容失真。故要求 scan_data.json 的 date 与 bar_date（日线最后一天）同为今日。
    """
    import subprocess, datetime
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    # 北京时间（UTC+8，中国无夏令时）
    bj = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
    if bj.hour < 15:          # 收盘前不跑，避免用盘中快照覆盖收盘数据
        print("[boost] 未到收盘，跳过")
        return
    today = bj.strftime("%Y-%m-%d")
    sf = os.path.join(HERE, "scan_data.json")
    try:
        o = json.load(open(sf, encoding="utf-8"))
        cur, bar = o.get("date"), o.get("bar_date")
    except Exception:
        cur, bar = None, None
    if cur == today and bar == today:
        print("[boost] 急跌稳股已是 %s 且日线新鲜（bar %s），无需补跑" % (cur, bar))
        return
    print("[boost] 数据不新鲜（日期 %s，日线 %s，今日 %s），开始补跑" % (cur, bar, today))
    py = sys.executable
    for script, limit in [("ci/daily_scan.py", 900), ("build_scan.py", 180)]:
        try:
            r = subprocess.run([py, os.path.join(HERE, script)], cwd=HERE, timeout=limit)
        except Exception as e:
            print("[boost] %s 异常：%s" % (script, e)); return
        if r.returncode != 0:
            print("[boost] %s 返回 %d，放弃本次补跑" % (script, r.returncode)); return
    # 补跑后双重校验：日期必须是今日交易日，且日线必须已落地，否则不提交，
    # 留给后续 signal.yml 档位重试（signal.yml 只 git add 固定几个文件，
    # 未 git add 的兜底产出不会被提交，不会污染线上数据）。
    try:
        d = json.load(open(sf, encoding="utf-8"))
        nd, nb = d.get("date"), d.get("bar_date")
    except Exception:
        nd, nb = None, None
    if nd != today:
        print("[boost] 补跑得到日期 %s（非今日交易日），不提交" % nd)
        return
    if nb != today:
        print("[boost] 日线尚未落地（日线 %s，快照 %s），本次不提交，留给下一档" % (nb, today))
        return
    subprocess.run(["git", "add", "scan_data.json", "scan.html"], cwd=HERE)
    print("[boost] 已 git add scan_data.json / scan.html，交由 signal.yml 一并提交")


def main():
    tpl = open(TPL, encoding="utf-8").read()
    js = open(JS, encoding="utf-8").read()
    obj = json.load(open(DATA, encoding="utf-8")) if os.path.exists(DATA) else {}
    snap = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    body = js.replace("__SNAPSHOT__", snap)
    html = tpl.replace("<!--PAGE_JS-->", "<script>\n" + body + "\n</script>")
    open(OUT, "w", encoding="utf-8").write(html)
    slots = obj.get("slots", {})
    n = max([len(v.get("rows", [])) for v in slots.values()] or [0])
    print("生成 index.html %d 字节，标的 %d 只，档位 %s"
          % (len(html.encode()), n, ",".join(slots.keys())))
    # 兜底逻辑失败不影响主页面生成
    try:
        boost_scan()
    except Exception as e:
        print("[boost] 兜底检查异常（不影响主流程）：%s" % e)
    return 0


if __name__ == "__main__":
    sys.exit(main())
