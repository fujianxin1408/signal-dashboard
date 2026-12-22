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
    """收盘后补齐急跌稳股数据（仅 GitHub Actions 环境生效），随 signal.yml 一并提交"""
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
        cur = json.load(open(sf, encoding="utf-8")).get("date")
    except Exception:
        cur = None
    if cur == today:
        print("[boost] 急跌稳股已是 %s，无需补跑" % cur)
        return
    print("[boost] 急跌稳股数据落后（现有 %s，今日 %s），开始补跑" % (cur, today))
    py = sys.executable
    for script, limit in [("ci/daily_scan.py", 900), ("build_scan.py", 180)]:
        try:
            r = subprocess.run([py, os.path.join(HERE, script)], cwd=HERE, timeout=limit)
        except Exception as e:
            print("[boost] %s 异常：%s" % (script, e)); return
        if r.returncode != 0:
            print("[boost] %s 返回 %d，放弃本次补跑" % (script, r.returncode)); return
    # 日期守卫：非交易日/隔夜快照不许写入，避免数据日期错乱
    try:
        d = json.load(open(sf, encoding="utf-8")).get("date")
    except Exception:
        d = None
    if d != today:
        print("[boost] 补跑得到日期 %s（非今日交易日），不提交" % d)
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
