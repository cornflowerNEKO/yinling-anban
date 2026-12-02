# -*- coding: utf-8 -*-
"""
银龄安伴 M1 结构自检脚本（tools/check-structure.py）

覆盖范围：
  1) 全部 JSON 可解析、全部 JS 语法合法（node --check）
  2) app.json 每个页面 4 文件齐全（js/json/wxml/wxss），pages/ 下无未登记孤儿页面
  3) tabBar 路径/图标、usingComponents 组件路径解析（含 app.json 全局组件）
  4) WXML 标签闭合；自定义组件标签必须已在页面 json 或 app.json 全局 usingComponents 声明
  5) api/index.js 端点与 mock/index.js handler 一一对应（精确表 + :param 动态表；
     反查孤立路由时，backend/*.js 直接 mock.match 的管理接口算「已使用」）
  6) styles/variables.wxss 深色主 token（--color-primary）与 #ffffff 对比度 ≥ 4.5
  7) 无 TODO / FIXME / 待补充 / 占位 / XXX 遗留标记（pages/api/mock/components/utils/styles/README）

用法：python tools/check-structure.py   （退出码 0 = 全部通过，1 = 存在错误）
口径与 docs/工程/工程基线.md 一致；本脚本只做结构/一致性检查，不做业务正确性评审。
"""
import json
import glob
import os
import re
import subprocess
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 这些目录不参与结构校验：
#   node_modules / .git / miniprogram_npm —— 生成物或版本库内部
#   .agent-teams —— DSH 团队状态（现已移出工作区，留着兼容旧检出）
#   .npm-cache / .tcb-home —— 缓存与 CLI 登录凭据（2026-10-12 补：它们里面的 .json 会被
#     JSON 校验段逐个计入，导致「通过 N 项检查」这个数字随缓存内容漂移；凭据目录也已移出工作区）
SKIP_DIRS = {"node_modules", ".git", "miniprogram_npm", ".agent-teams", ".npm-cache", ".tcb-home"}

errors = []
warns = []
checks = []


def rel(p):
    return os.path.relpath(p, ROOT).replace("\\", "/")


def read(p):
    return open(p, encoding="utf-8").read()


def walk():
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for f in filenames:
            yield os.path.join(dirpath, f)


def add_err(msg):
    errors.append(msg)


def add_warn(msg):
    warns.append(msg)


def add_check(msg):
    checks.append(msg)


def strip_css_comments(text):
    """去掉 CSS/JS 块注释。

    检查 CSS 声明值时必须先剥注释：规则里常写「原word-break:break-all 会…」
    这类说明，若不剥就会把注释里的旧写法当成真实声明误报。
    """
    return re.sub(r"/\*.*?\*/", "", text or "", flags=re.S)


files = list(walk())

# ---------- 1. JSON 解析 ----------
for f in files:
    if f.lower().endswith(".json"):
        try:
            json.loads(read(f))
            checks.append("JSON ok: " + rel(f))
        except Exception as e:
            add_err("JSON 解析失败 %s: %s" % (rel(f), e))

# ---------- 2. JS 语法 ----------
node_ok = True
try:
    subprocess.run(["node", "--version"], capture_output=True, text=True, check=True)
except Exception:
    node_ok = False
    add_warn("未找到 node，跳过 JS 语法检查")

if node_ok:
    for f in files:
        if f.lower().endswith(".js"):
            r = subprocess.run(["node", "--check", f], capture_output=True, text=True)
            if r.returncode != 0:
                add_err("JS 语法错误 %s:\n%s" % (rel(f), r.stderr.strip()))
            else:
                checks.append("JS ok: " + rel(f))

app_path = os.path.join(ROOT, "app.json")
try:
    app = json.loads(read(app_path))
except Exception as e:
    add_err("app.json 解析失败: %s" % e)
    app = {}

pages = app.get("pages", [])
page_set = set(pages)

# ---------- 3. app.json 每个页面 4 文件齐全 ----------
for page in pages:
    base = os.path.join(ROOT, page.replace("/", os.sep))
    ok = True
    for ext in (".js", ".json", ".wxml", ".wxss"):
        if os.path.isfile(base + ext):
            checks.append("page file ok: %s%s" % (page, ext))
        else:
            add_err("页面 %s 缺少文件: %s%s" % (page, page, ext))
            ok = False
    if ok:
        checks.append("page 4 文件齐全: %s" % page)

# ---------- 4. pages/ 下未登记的孤儿页面（路由与实际文件一致） ----------
# 注意：rel() 返回的是 "pages/index/index.wxml"（**没有前导斜杠**），
# 原判断用 "/pages/" 永远不命中 → 这段检查从来没执行过（2026-11-02 修）。
_orphans = []
for f in files:
    if not f.lower().endswith((".js", ".json", ".wxml", ".wxss")):
        continue
    r = rel(f)
    if not r.startswith("pages/"):
        continue
    page = r[: r.rfind(".")]
    if page not in page_set:
        _orphans.append(r)
if _orphans:
    add_err("pages/ 下存在未在 app.json 登记的页面文件: " + ", ".join(_orphans))
else:
    add_check("pages/ 下没有被遗漏登记的页面文件（孤儿页面检查已生效）")

# ---------- 5. tabBar ----------
tb = app.get("tabBar", {})
for item in tb.get("list", []):
    if item["pagePath"] not in page_set:
        add_err("tabBar pagePath 未在 pages 中登记: " + item["pagePath"])
    for k in ("iconPath", "selectedIconPath"):
        p = os.path.join(ROOT, item[k].replace("/", os.sep))
        if not os.path.isfile(p):
            add_err("tabBar 图标缺失: " + item[k])
        else:
            checks.append("tabbar icon ok: " + item[k])

# ---------- 6. usingComponents 路径解析 ----------
def resolve_component(base_dir, comp_path):
    if comp_path.startswith("/"):
        base = os.path.join(ROOT, comp_path.lstrip("/").replace("/", os.sep))
    else:
        base = os.path.normpath(os.path.join(base_dir, comp_path.replace("/", os.sep)))
    return [base + e for e in (".js", ".json", ".wxml", ".wxss") if not os.path.isfile(base + e)]


global_components = app.get("usingComponents") or {}

for f in files:
    if not f.lower().endswith(".json"):
        continue
    try:
        data = json.loads(read(f))
    except Exception:
        continue
    if not isinstance(data, dict) or "usingComponents" not in data:
        continue
    for name, path in (data.get("usingComponents") or {}).items():
        missing = resolve_component(os.path.dirname(f), path)
        if missing:
            add_err("组件 %s (%s) 在 %s 中缺失文件: %s" % (name, path, rel(f), [rel(m) for m in missing]))
        else:
            checks.append("component ok: %s -> %s (from %s)" % (name, path, rel(f)))

# ---------- 7. WXML 标签闭合 ----------
VOID = {
    "image", "input", "import", "include", "wxs", "slot", "icon", "progress",
    "checkbox", "radio", "switch", "audio", "video", "camera", "canvas",
    "live-player", "open-data", "ad", "navigator", "rich-text",
}
for f in files:
    if not f.lower().endswith(".wxml"):
        continue
    src = read(f)
    src = re.sub(r"<!--.*?-->", "", src, flags=re.S)
    stack = []
    bad = None
    for m in re.finditer(r"<\s*(/?)\s*([a-zA-Z][\w-]*)((?:\"[^\"]*\"|'[^']*'|[^>\"'])*?)(/?)\s*>", src):
        closing, tag, attrs, selfclose = m.group(1), m.group(2), m.group(3), m.group(4)
        if tag.lower() in VOID or selfclose:
            continue
        if closing:
            if not stack or stack[-1] != tag:
                bad = "意外的 </%s>，当前栈 %s" % (tag, stack[-8:])
                break
            stack.pop()
        else:
            stack.append(tag)
    if bad or stack:
        add_err("WXML 标签不匹配 %s: %s" % (rel(f), bad or ("未闭合 %s" % stack)))
    else:
        checks.append("WXML ok: " + rel(f))

# ---------- 8. WXML 自定义组件标签必须已声明 ----------
BUILTIN = {
    "view", "scroll-view", "swiper", "swiper-item", "movable-area", "movable-view",
    "cover-view", "cover-image", "icon", "text", "rich-text", "progress", "button",
    "checkbox", "checkbox-group", "editor", "form", "input", "label", "picker",
    "picker-view", "picker-view-column", "radio", "radio-group", "slider", "switch",
    "textarea", "navigator", "functional-page-navigator", "audio", "camera", "image",
    "live-player", "live-pusher", "video", "voip-room", "map", "canvas", "web-view",
    "ad", "official-account", "open-data", "page-meta", "navigation-bar",
    "match-media", "keyboard-accessory", "root-portal", "page-container",
    "share-element", "block", "template", "import", "include", "wxs", "slot",
}
# wxml 片段（被 <include src="..."> 引入）的组件由**包含它的页面**声明：
# 例如 index.wxml include child-home.wxml，skeleton 声明在 index.json 里。
# 只看片段自己的 json 会误报"未声明"，所以先建 include 关系，再向上合并声明。
_include_parents = {}
for _g in files:
    if not _g.lower().endswith(".wxml"):
        continue
    try:
        _gsrc = re.sub(r"<!--.*?-->", "", read(_g), flags=re.S)
    except Exception:
        continue
    for _m in re.finditer(r'<include\s+src="([^"]+)"', _gsrc):
        _target = os.path.normpath(os.path.join(os.path.dirname(_g), _m.group(1)))
        _include_parents.setdefault(_target, []).append(_g)


def _components_for(wxml_path, depth=0):
    own = {}
    sibling = wxml_path[:-5] + ".json"
    if os.path.isfile(sibling):
        try:
            jd = json.loads(read(sibling))
            if isinstance(jd, dict):
                own = jd.get("usingComponents") or {}
        except Exception:
            own = {}
    merged = dict(own)
    if depth < 6:
        for parent in _include_parents.get(os.path.normpath(wxml_path), []):
            merged.update(_components_for(parent, depth + 1))
    return merged


for f in files:
    if not f.lower().endswith(".wxml"):
        continue
    local_components = _components_for(f)
    allowed = set(global_components) | set(local_components)
    src = read(f)
    src = re.sub(r"<!--.*?-->", "", src, flags=re.S)
    src = re.sub(r"\{\{.*?\}\}", "", src, flags=re.S)
    for tag in re.findall(r"<(?![/!])\s*([a-zA-Z][a-zA-Z0-9-]*)", src):
        t = tag.lower()
        if t in BUILTIN or t in allowed:
            continue
        add_err("WXML %s 使用了未声明的自定义组件 <%s>（需在页面 json 或 app.json 全局 usingComponents 声明）" % (rel(f), tag))

# ---------- 9. WXSS 花括号配对 ----------
for f in files:
    if not f.lower().endswith(".wxss"):
        continue
    src = re.sub(r"/\*.*?\*/", "", read(f), flags=re.S)
    if src.count("{") != src.count("}"):
        add_err("WXSS 花括号不配对 %s: {=%d }=%d" % (rel(f), src.count("{"), src.count("}")))
    else:
        checks.append("WXSS ok: " + rel(f))

# ---------- 10. api ↔ mock 端点一一对应 ----------
METHOD = {"get": "GET", "post": "POST", "put": "PUT", "del": "DELETE"}
api_src = read(os.path.join(ROOT, "api", "index.js"))
mock_src = read(os.path.join(ROOT, "mock", "index.js"))

api_endpoints = []  # (VERB, path, is_dynamic)
for m in re.finditer(r"request\.(get|post|put|del)\(\s*'([^']*)'(\s*\+)?", api_src):
    api_endpoints.append((METHOD[m.group(1)], m.group(2), bool(m.group(3))))

mock_exact = set(re.findall(r"'((?:GET|POST|PUT|DELETE)\s+/[^']+)'\s*:", mock_src))
mock_dynamic = re.findall(r"method:\s*'([A-Z]+)',[\s\S]*?path:\s*'([^']+)'", mock_src)


def normalize_dynamic(path):
    # '/api/elder/:id' -> '/api/elder'
    return re.sub(r"/:[^/]+$", "", path)


missing = []
for verb, path, is_dyn in api_endpoints:
    if not is_dyn:
        key = verb + " " + path.rstrip("/")
        if key not in mock_exact:
            missing.append(key)
    else:
        base = path.rstrip("/")
        hit = any(dm == verb and normalize_dynamic(dp) == base for dm, dp in mock_dynamic)
        if not hit:
            missing.append(verb + " " + base + "/:param")

if not api_endpoints:
    add_err("未能从 api/index.js 解析出任何端点（检查 request.get/post/put/del 写法）")
elif missing:
    for item in missing:
        add_err("api 端点缺少 mock handler: %s" % item)
else:
    checks.append("api<->mock 端点一一对应：%d 个 api 端点全部命中 mock handler（精确 %d + 动态 %d）" % (
        len(api_endpoints), len(mock_exact), len(mock_dynamic)))

# 反向：mock 有而 api 未使用的路由（仅提示，兼容域保留）
# 例外：本地后端（backend/*.js）会绕过 api/index.js 直接 `mock.match(VERB, path)`
# 取管理类接口 —— 例如后台面板写语音开关的 `PUT /api/app/settings`。
# 只拿 api/index.js 当唯一调用方会把它误报成「孤立路由」，所以把后端的消费方也算进来。
api_norm = set()
for verb, path, is_dyn in api_endpoints:
    api_norm.add(verb + " " + path.rstrip("/"))

backend_norm = set()
backend_dir = os.path.join(ROOT, "backend")
if os.path.isdir(backend_dir):
    for name in sorted(os.listdir(backend_dir)):
        if not name.endswith(".js"):
            continue
        bsrc = read(os.path.join(backend_dir, name))
        for bm in re.finditer(r"mock\.match\(\s*'([A-Z]+)'\s*,\s*'([^']+)'", bsrc):
            backend_norm.add(bm.group(1) + " " + bm.group(2).rstrip("/"))

mock_norm = set(mock_exact)
for dm, dp in mock_dynamic:
    mock_norm.add(dm + " " + normalize_dynamic(dp))
served = mock_norm & backend_norm
if served:
    checks.append("mock 被本地后端直接消费的接口 %d 个（不算孤立路由）：%s" % (
        len(served), ", ".join(sorted(served))))
extra = sorted(mock_norm - api_norm - backend_norm)
if extra:
    for item in extra:
        add_warn("mock 存在 api 与 backend 都未使用的路由（如为兼容域请保留）: " + item)
else:
    checks.append("mock 路由与 api 端点双向一致（无冗余路由）")

# ---------- 11. 深色主 token 对比度（WCAG） ----------
css_src = read(os.path.join(ROOT, "styles", "variables.wxss"))
WHITE = "#ffffff"


def hex_rgb(h):
    return int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16)


def lin(c):
    c = c / 255.0
    return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4


def luminance(h):
    r, g, b = hex_rgb(h)
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def contrast(a, b):
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


m = re.search(r"--color-primary:\s*(#[0-9a-fA-F]{6})", css_src)
if not m:
    add_err("styles/variables.wxss 未找到 --color-primary 定义")
else:
    ratio = contrast(m.group(1), WHITE)
    if ratio < 4.5:
        add_err("--color-primary %s 与 #ffffff 对比度 %.2f < 4.5（适老化硬指标）" % (m.group(1), ratio))
    else:
        checks.append("--color-primary %s 与 #ffffff 对比度 %.2f >= 4.5" % (m.group(1), ratio))
for token in ("--color-primary-dark", "--color-danger-deep"):
    mm = re.search(re.escape(token) + r":\s*(#[0-9a-fA-F]{6})", css_src)
    if mm:
        checks.append("%s %s 与 #ffffff 对比度 %.2f" % (token, mm.group(1), contrast(mm.group(1), WHITE)))

# ---------- 12. 无 TODO / 待补充 / 占位 / XXX 遗留标记 ----------
MARK_RE = re.compile(r"TODO|FIXME|待补充|占位|XXX")
scan_roots = [
    os.path.join(ROOT, "pages"),
    os.path.join(ROOT, "api"),
    os.path.join(ROOT, "mock"),
    os.path.join(ROOT, "components"),
    os.path.join(ROOT, "utils"),
    os.path.join(ROOT, "styles"),
    os.path.join(ROOT, "README.md"),
]
seen = set()
for root in scan_roots:
    if os.path.isfile(root):
        items = [root]
    else:
        items = [os.path.join(dp, fn) for dp, dns, fns in os.walk(root) for fn in fns]
    for f in items:
        if f in seen:
            continue
        seen.add(f)
        if not f.lower().endswith((".js", ".wxml", ".wxss", ".json", ".md")):
            continue
        # 骨架屏组件豁免：它的本职就是"占位块"，注释里出现「占位」是描述而不是遗留标记。
        # 只豁免这一个组件目录，其他地方照旧按关键词扫。
        if rel(f).replace("\\", "/").startswith("components/skeleton/"):
            checks.append("无遗留标记（骨架屏按设计豁免「占位」描述）: " + rel(f))
            continue
        src = read(f)
        hits = [str(i + 1) for i, line in enumerate(src.splitlines()) if MARK_RE.search(line)]
        if hits:
            add_err("遗留标记（TODO/待补充/占位/XXX）%s 行 %s" % (rel(f), ", ".join(hits)))
        else:
            checks.append("无遗留标记: " + rel(f))

# ---------- 13. 埋点口径与策划书 14.5 逐字一致（F-F05） ----------
# 功能规划 R-12：四个指标的口径「不许改写，只能缩小采集范围」。
# 这段直接从策划书正文抽出 14.5 的四行表格，与 config/index.js 里的字符串比对：
# 谁改了一边、或是把全角引号写成了半角，这里就会红。
#
# ⚠️ 策划书可以**移出工作区存档**（用户要求「工作区只留程序必要的东西」）：
# 移出后先找桌面存档（只读引用，不要求搬回来）—— 找得到就照常核对，
# 两处都没有才明确跳过并说明原因，而不是让整个门禁崩掉。
# 存档位置：桌面 archive/docs/docs/银龄安伴-策划书.md
plan_path = os.path.join(ROOT, "docs", "银龄安伴-策划书.md")
if not os.path.exists(plan_path):
    _archive_plan = os.path.join(os.path.dirname(ROOT), "archive", "docs", "docs", "银龄安伴-策划书.md")
    if os.path.exists(_archive_plan):
        plan_path = _archive_plan
        print("  · 工作区无策划书，使用桌面存档核对：" + _archive_plan)
config_src = read(os.path.join(ROOT, "config", "index.js"))

METRIC_ROW_RE = re.compile(
    r"^\|\s*(建档完成率|老人激活率|次周确认率|子女通知有效率)\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*$"
)
doc_rows = []
if not os.path.exists(plan_path):
    print("  · 策划书已移出工作区（存档于桌面 archive）→ 跳过「埋点口径逐字一致」核对（4 项）")
else:
    for line in read(plan_path).splitlines():
        mm = METRIC_ROW_RE.match(line)
        if mm:
            doc_rows.append((mm.group(1), mm.group(2), mm.group(3)))

    if len(doc_rows) != 4:
        add_err("未能从策划书 14.5 解析出四个关键指标（期望 4 行，实际 %d 行）" % len(doc_rows))
    else:
        for name, define, formula in doc_rows:
            missing_parts = [s for s in (name, define, formula) if s not in config_src]
            if missing_parts:
                add_err("config/index.js 的埋点口径与策划书 14.5 不一致（缺失：%s）" % " / ".join(missing_parts))
            else:
                add_check("埋点口径逐字一致: " + name)

# ---------- 14. 埋点三道闸门与复算脚本存在（F-F05 可验收的前提） ----------
track_src = read(os.path.join(ROOT, "utils", "track.js"))
for token, label in (
    ("EVENTS", "事件白名单"),
    ("SENSITIVE_KEYS", "敏感键黑名单"),
    ("MAX_VALUE_LEN", "长文本闸门"),
):
    if token not in config_src:
        add_err("埋点%s未在 config/index.js 定义: %s" % (label, token))
    elif token not in track_src:
        add_err("埋点%s未在 utils/track.js 落地: %s" % (label, token))
    else:
        add_check("埋点闸门存在: " + label)

recompute = os.path.join(ROOT, "tools", "metrics-recompute.js")
if os.path.isfile(recompute):
    add_check("四指标独立复算脚本存在: tools/metrics-recompute.js")
else:
    add_err("缺少四指标独立复算脚本 tools/metrics-recompute.js（F-F05 第 3 条验收）")

# 键盘输入计数必须是框架级钩子：老人端刻意零键盘，不应为了埋点给它加输入框
if "onKeyboardHeightChange" in track_src:
    add_check("键盘输入计数走框架级钩子（不为埋点改老人端 UI）")
else:
    add_err("键盘输入计数未走框架级钩子（wx.onKeyboardHeightChange）")

# ---------- 死样式守卫：删掉的 UI 不许把样式留在文件里 ----------
# 做法：把每个 wxss 的类选择器拿到「同目录（app.wxss 则全项目）的 wxml」里找。
# 关键是要放过动态拼接的类名（class="med-status--{{status}}" 这类在 wxml 里
# 永远搜不到 med-status--taken），判据是：该类的基名存在 "--{{" 用法就跳过。
def collect_wxss():
    out = []
    for base in ("pages", "components"):
        for dirpath, _dirs, files in os.walk(os.path.join(ROOT, base)):
            for name in files:
                if name.endswith(".wxss"):
                    out.append(os.path.join(dirpath, name))
    return out


def wxml_text_of(wxss_path):
    if os.path.basename(wxss_path) == "app.wxss":
        dirs_to_scan = [os.path.join(ROOT, "pages"), os.path.join(ROOT, "components")]
    else:
        dirs_to_scan = [os.path.dirname(wxss_path)]
    buf = []
    for d in dirs_to_scan:
        if not os.path.isdir(d):
            continue
        for dirpath, _dirs, files in os.walk(d):
            for name in files:
                if name.endswith(".wxml"):
                    _t = read(os.path.join(dirpath, name))
                    # `<include src="…">` 的片段（如 includes/child-home.wxml）也要算进来：
                    # 否则片段里的 class 会被判成"未被任何 wxml 使用"（2026-11-02）
                    for _m in re.finditer(r'<include\s+src="([^"]+)"\s*/?>', _t):
                        _p = os.path.normpath(os.path.join(dirpath, _m.group(1)))
                        if os.path.isfile(_p):
                            _t += "\n" + read(_p)
                    buf.append(_t)
    return "\n".join(buf)


dead_css = []
for wxss_path in collect_wxss():
    css_text = re.sub(r"/\*.*?\*/", "", read(wxss_path), flags=re.S)
    wxml_text = wxml_text_of(wxss_path)
    if not wxml_text.strip():
        continue
    # 动态拼接：记下所有出现过 "--{{" 的基名
    dynamic_bases = set()
    # 注意别加 class="... 前缀：前面的 [^"]* 是贪婪的，会把基名截成最后一个字母
    for m in re.finditer(r"([a-zA-Z][a-zA-Z0-9_-]*)--\{\{", wxml_text):
        dynamic_bases.add(m.group(1))
    for m in re.finditer(r"\.([a-zA-Z][a-zA-Z0-9_-]*)", css_text):
        cls = m.group(1)
        base = cls.split("--")[0]
        if base in dynamic_bases:
            continue
        if re.search(r"(^|[^a-zA-Z0-9_-])" + re.escape(cls) + r"(?![a-zA-Z0-9_-])", wxml_text):
            continue
        rel = os.path.relpath(wxss_path, ROOT).replace("\\", "/")
        dead_css.append("%s 里的 .%s" % (rel, cls))

if dead_css:
    add_err("存在 %d 处未被任何 wxml 使用的样式（随删掉的 UI 一起清理）:\n      - %s"
            % (len(dead_css), "\n      - ".join(sorted(set(dead_css)))))
else:
    add_check("无死样式：每个类名都能在对应 wxml 中找到（含动态拼接豁免）")

# ---------- hero 头像区不得退化（用户实测：头像被挤成椭圆 + 昵称竖排单字） ----------
# 成因是 hero 里并排放了一个长文案按钮（「切到老人端 ⇄」），
# 把 hero__body 压到极窄；叠加 .hero__meta 的 word-break:break-all
# 会让中文逐字断行，成竖排一条。这两条一起守护，别再退化回去。
mine_wxss = read(os.path.join(ROOT, "pages", "mine", "mine.wxss"))
mine_wxml = read(os.path.join(ROOT, "pages", "mine", "mine.wxml"))

avatar_rule = re.search(r"\.hero__avatar\s*\{([^}]*)\}", strip_css_comments(mine_wxss))
avatar_btn_rule = re.search(r"\.hero__avatar-btn\s*\{([^}]*)\}", strip_css_comments(mine_wxss))
if not avatar_rule:
    add_err("pages/mine/mine.wxss 缺少 .hero__avatar 规则")
else:
    avatar_body = avatar_rule.group(1)
    # 圆形的**唯一可信来源**是外层 view：<button> 自带 display:block + width:100%
    # 的框架默认样式，真机上压不住，写在 button 上必然变椭圆（用户实测）。
    if "border-radius:50%" not in avatar_body.replace(" ", ""):
        add_err(".hero__avatar 缺少 border-radius:50%（头像应为正圆）")
    if "flex-shrink" not in avatar_body:
        add_err(".hero__avatar 缺少 flex-shrink:0（会被兄弟元素挤压变形）")
    # 宽高必须成对出现且相等：只写 height 会出现「高度对、宽度被拉满」的椭圆
    w = re.search(r"(?:^|[\s;])width:\s*(\d+)rpx", avatar_body)
    h = re.search(r"(?:^|[\s;])height:\s*(\d+)rpx", avatar_body)
    if not w or not h:
        add_err(".hero__avatar 必须同时写 width/height（缺一个都会变形）")
    elif w.group(1) != h.group(1):
        add_err(".hero__avatar 的 width(%srpx) 与 height(%srpx) 不等 —— 必然是椭圆"
                % (w.group(1), h.group(1)))

if not avatar_btn_rule:
    add_err("pages/mine/mine.wxss 缺少 .hero__avatar-btn 规则"
            "（头像按钮已拆成外层 view 定尺寸 + 内层 button 点按）")
else:
    btn_body = avatar_btn_rule.group(1)
    if "width:100%" not in btn_body.replace(" ", ""):
        add_err(".hero__avatar-btn 缺少 width:100%（应铺满外层 .hero__avatar）")
    if "border-radius:50%" not in btn_body.replace(" ", ""):
        add_err(".hero__avatar-btn 缺少 border-radius:50%（否则 button 自身直角会露出）")
    # flex 子项默认 min-width/min-height:auto，内容过宽会反过来把父级撑成椭圆。
    # 这是「头像两轮都修不好」的真凶之一，必须守住 min-*:0。
    if "min-width:0" not in btn_body.replace(" ", ""):
        add_err(".hero__avatar-btn 缺少 min-width:0 —— flex 子项默认 auto，"
                "文字/图片会把父容器撑成椭圆（用户实测）")

# ⚠️ 最关键的一条：头像内的文字/图片不能是「display:block 的无宽高元素」。
# <text> 设成 block 后会在 flex 父容器里按内容撑开，把头像顶成横向椭圆——
# 用户实测两轮都以为是 button 的问题，实际是这里的子元素。
avatar_text_rule = re.search(r"\.hero__avatar-text\s*\{([^}]*)\}", strip_css_comments(mine_wxss))
if not avatar_text_rule:
    add_err("pages/mine/mine.wxss 缺少 .hero__avatar-text 规则")
else:
    text_body = avatar_text_rule.group(1).replace(" ", "")
    if "display:block" in text_body:
        add_err(".hero__avatar-text 不能用 display:block —— <text> 变块级会按内容撑开"
                "父容器，把头像变成椭圆（用户实测两轮的真根因）")
    # 逐行匹配「独立的 width:/height:」，避免 max-width/min-width 干扰
    decl = avatar_text_rule.group(1)
    tw = re.search(r"(?:^|[\s;])width:\s*(\d+)rpx", decl)
    th = re.search(r"(?:^|[\s;])height:\s*(\d+)rpx", decl)
    if not tw or not th or tw.group(1) != th.group(1):
        add_err(".hero__avatar-text 必须写等值的 width/height 与头像同尺寸"
                "（否则文字撑开父容器 → 椭圆）")

avatar_img_rule = re.search(r"\.hero__avatar-img\s*\{([^}]*)\}", strip_css_comments(mine_wxss))
if avatar_img_rule and "flex-shrink" not in avatar_img_rule.group(1):
    add_err(".hero__avatar-img 缺少 flex-shrink:0（换头像后可能被挤压变形）")

# ---------- 头像必须转 base64 再存（用户实测「换不了头像」） ----------
# 微信 chooseAvatar 给的是**临时路径** wxfile://tmp_xxx，小程序重启后立刻失效。
# 原实现把它原样存进后端 → 换完刷新又变回空白，看起来就是「换了没反应」。
# 必须先读成 base64 再存（与 bind/edit 的凭证图同一口径）。
mine_js = read(os.path.join(ROOT, "pages", "mine", "mine.js"))
if "onChooseAvatar" in mine_js:
    chooser = re.search(r"onChooseAvatar\(e\)\s*\{(.*?)\n  \},", mine_js, re.S)
    if not chooser:
        add_err("pages/mine/mine.js 里找不到 onChooseAvatar 定义")
    else:
        body_txt = strip_css_comments(chooser.group(1))
        # 只读原始路径（e.detail.avatarUrl）直接存库 = 存了临时路径，重启即失效。
        # 不能靠变量名判断（叫 url/path/raw 都能绕过），改为**禁止把原始路径变量传进 saveProfile**：
        # 提取 e.detail.avatarUrl 赋值的那个变量名，再看它有没有被直接存库。
        raw_names = re.findall(r"(?:const|let|var)\s+(\w+)\s*=\s*(?:e\.detail\s*&&\s*e\.detail\.avatarUrl|e\.detail\.avatarUrl)",
                               body_txt)
        raw_names += re.findall(r"(?:const|let|var)\s+(\w+)\s*=\s*\(e\.detail\s*&&\s*e\.detail\.avatarUrl\)\s*\|\|\s*[^;]+", body_txt)
        raw_names = set(raw_names)
        for nm in raw_names:
            if re.search(r"saveProfile\(\s*\{[^}]*avatarUrl:\s*" + re.escape(nm) + r"\b", body_txt):
                add_err("onChooseAvatar 把微信临时路径(%s)直接存库了 —— 临时路径重启即失效，"
                        "表现为「换头像没反应」（用户实测）。必须先 readAvatarBase64 转 base64" % nm)
        if "readAvatarBase64" not in body_txt:
            add_err("onChooseAvatar 未调用 readAvatarBase64 —— 需把临时路径转成 base64 再存")
        # 存库必须带 data URL 前缀（与「更改个人信息」页同一口径）：
        # 裸 base64 会被 avatarSrcOf 当失效值丢掉，现象是"换了头像却显示空白"。
        if "dataUrlOf" not in body_txt:
            add_err("onChooseAvatar 存头像前要用 userProfile.dataUrlOf 补 data URL 前缀 —— "
                    "裸 base64 会被 avatarSrcOf 判为无效值，头像存了却不显示（用户实测）")

# 头像 <image> 必须用算好的 avatarSrc，且判空也要用它
if "src=\"{{avatarSrc}}\"" not in mine_wxml:
    add_err("pages/mine/mine.wxml 的头像 <image> 应使用 avatarSrc"
            "（由 avatarSrcOf 统一补 data URL 前缀并过滤失效临时路径）")
if re.search(r'wx:if="\{\{userInfo\.avatarUrl\}\}"', mine_wxml):
    add_err("头像 <image> 的判空条件不该用 userInfo.avatarUrl —— "
            "历史脏数据里是已失效的临时路径，会渲染出空白图；应与 src 同用 avatarSrc")

# avatarSrcOf 必须兼容**历史裸 base64**（早期版本存的值没有 data: 前缀）。
# 只认 data:/URL 的话，这些历史头像会被判成"失效相对路径"而显示空白。
userprof_js = read(os.path.join(ROOT, "utils", "userProfile.js"))
_src_fn = re.search(r"function avatarSrcOf\([^)]*\)\s*\{(.*?)\n\}", userprof_js, re.S)
if not _src_fn:
    add_err("utils/userProfile.js 里找不到 avatarSrcOf 定义")
elif "dataUrlOf(" not in _src_fn.group(1):
    add_err("avatarSrcOf 没调用 dataUrlOf —— 历史裸 base64（无 data: 前缀）会被判为无效值，"
            "表现为「换过头像但一直显示空白」")

meta_rule = re.search(r"\.hero__meta\s*\{([^}]*)\}", strip_css_comments(mine_wxss))
if meta_rule and re.search(r"word-break:\s*break-all", meta_rule.group(1)):
    add_err(".hero__meta 用了 word-break:break-all —— 空间一窄中文会逐字断行成竖排"
            "（用户实测「已/登/录」竖着排），应改 word-break:normal")

if "hero__switch" in mine_wxml:
    add_err("pages/mine/mine.wxml 的 hero 区又出现了 hero__switch 按钮 —— "
            "它与下方「当前身份」胶囊功能重复，且长文案会把昵称挤成竖排（用户实测）")

if mine_wxml.count("onSwitchRole") > 2:
    add_err("pages/mine/mine.wxml 里 onSwitchRole 绑定超过 2 处 —— "
            "身份切换应只保留下方「当前身份」的两个胶囊")

# ---------- 发版后必须能提示重启（否则用户一直跑旧代码） ----------
app_js_text = read(os.path.join(ROOT, "app.js"))
if "getUpdateManager" not in app_js_text or "applyUpdate" not in app_js_text:
    add_err("app.js 缺少版本更新提示（getUpdateManager + applyUpdate）—— "
            "发新版后不重启小程序的用户会一直跑旧代码，现象是「更新了怎么没变化」")
else:
    add_check("启动时检查小程序版本更新（getUpdateManager + applyUpdate）")

# ---------- 语音播报：三端入口都要挂 /api/tts，老人端必须真接 utils/tts ----------
_tts_missing = []
for _rel in ("backend/server.js", "cloud/app.js", "cloud/server.js"):
    if "'/api/tts'" not in read(os.path.join(ROOT, *_rel.split("/"))):
        _tts_missing.append(_rel)
if _tts_missing:
    add_err("以下服务入口没挂 '/api/tts'（老人端「听一遍」会 404）: " + "、".join(_tts_missing))
else:
    add_check("三端入口都挂了 /api/tts（本地后端 / 云函数 / 云托管）")

_ask_js = read(os.path.join(ROOT, "pages", "elder", "ask.js"))
if "require('../../utils/tts')" not in _ask_js or "tts.speak(" not in _ask_js:
    add_err("pages/elder/ask.js 没接 utils/tts —— 「听一遍」必须走 tts.speak，"
            "不能再退回只显示文字稿（用户要求：老人端 AI 回答语音播报）")
else:
    add_check("老人端问答页接入真实语音播报（utils/tts.speak）")

# ---------- 源码不得混入编码乱码（历史事故：中文注释变成 `????`） ----------
# 曾经因为写文件时编码不对，注释整段变成问号；界面看不出来，但代码可读性直接没了，
# 而且是**不可逆**的（原文已丢）。这条拦住它：源码（不含第三方依赖）出现
# 连续 4 个以上问号或典型乱码字样，一律报错。
mojibake_files = []
MOJIBAKE_ROOTS = ["pages", "components", "utils", "config", "api", "authz", "mock"]
for root_name in MOJIBAKE_ROOTS:
    root_dir = os.path.join(ROOT, root_name)
    if not os.path.isdir(root_dir):
        continue
    for dirpath, _dirs, files in os.walk(root_dir):
        for name in files:
            if not name.endswith((".js", ".wxml", ".wxss", ".json", ".py")):
                continue
            p = os.path.join(dirpath, name)
            try:
                with open(p, "r", encoding="utf-8") as fh:
                    for lineno, line in enumerate(fh, 1):
                        if re.search(r"\?{4,}", line) or re.search("锟斤拷|烫烫烫|屯屯屯", line):
                            rel_p = os.path.relpath(p, ROOT).replace("\\", "/")
                            mojibake_files.append("%s:%d" % (rel_p, lineno))
            except (UnicodeDecodeError, OSError):
                rel_p = os.path.relpath(p, ROOT).replace("\\", "/")
                mojibake_files.append("%s（文件不是合法 UTF-8）" % rel_p)

if mojibake_files:
    add_err("源码里混入了编码乱码（原文已丢失，需按上下文重写该行注释）:\n      - %s"
            % "\n      - ".join(sorted(set(mojibake_files))))
else:
    add_check("源码无编码乱码（连续问号 / 锟斤拷 类字样）")

# ---------- 用户可见文案不得出现开发/账单词（2026-10-28 用户要求）----------
# 为什么做成门禁：这类词一旦回流（"余额不足""密钥不对""服务端未配置"），
# 用户既看不懂、也不该看到；单靠人工审查守不住。
BANNED_COPY = ['余额不足', '密钥', '服务端', '云函数', 'baseUrl', 'MOCK', 'ai-config',
               '接口不存在', '未配置', '演示环境']
copy_leaks = []
for p in glob.glob(os.path.join(ROOT, "pages", "**", "*.wxml"), recursive=True) + \
        glob.glob(os.path.join(ROOT, "components", "**", "*.wxml"), recursive=True):
    with open(p, "r", encoding="utf-8") as fh:
        text = fh.read()
    text = re.sub(r"<!--[\s\S]*?-->", "", text)   # 注释不算用户可见
    for w in BANNED_COPY:
        if w in text:
            rel_p = os.path.relpath(p, ROOT).replace("\\", "/")
            copy_leaks.append("%s: 出现「%s」" % (rel_p, w))
for p in glob.glob(os.path.join(ROOT, "pages", "**", "*.js"), recursive=True) + \
        glob.glob(os.path.join(ROOT, "utils", "*.js")):
    with open(p, "r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            # 只看会显示给用户的那些调用/字段
            if not re.search(r"(tip\.show\(|showToast\(|showModal\(|title:|content:|notice:)", line):
                continue
            for w in BANNED_COPY:
                if w in line:
                    rel_p = os.path.relpath(p, ROOT).replace("\\", "/")
                    copy_leaks.append("%s:%d: 出现「%s」" % (rel_p, lineno, w))
if copy_leaks:
    add_err("用户可见文案里出现开发/账单词（应改成用户能懂的下一步）:\n      - %s"
            % "\n      - ".join(sorted(set(copy_leaks))))
else:
    add_check("用户可见文案无开发/账单词（余额/密钥/服务端/未配置…）")

# ---------- 云函数定时触发器：cloudbaserc 声明 vs 各函数 config.json（2026-11-02）----------
# 线上四个定时器曾经**一个都没创建**：cloudbaserc 里声明了，但按目录上传时只读 config.json，
# 而 config.json 里没有 triggers —— 提醒扫描/推送/额度重置全部不跑，用户"订阅了收不到"。
_cb = json.load(open(os.path.join(ROOT, "cloudbaserc.json"), "r", encoding="utf-8"))
for _fn in (_cb.get("functions") or []):
    _name = str(_fn.get("name") or "")
    _decl = (_fn.get("triggers") or [])
    if not _decl:
        continue
    _cfg_path = os.path.join(ROOT, "cloudfunctions", _name, "config.json")
    _have = []
    try:
        _have = (json.load(open(_cfg_path, "r", encoding="utf-8")).get("triggers") or [])
    except Exception:
        _have = []
    _miss = [t.get("name") for t in _decl if t.get("name") not in [x.get("name") for x in _have]]
    if _miss:
        add_err("云函数 " + _name + " 的 config.json 缺少定时触发器：" + ", ".join(map(str, _miss)) +
                "（按目录上传时不会创建 → 线上不会跑）")
    else:
        add_check("云函数 " + _name + " 定时触发器与 cloudbaserc 一致（" + str(len(_decl)) + " 个）")

# ---------- tabBar 页清单与 app.json 一致（2026-11-02）----------
# utils/router.js 靠 config/tabPages.js 判断"这是不是底栏页"。
# 两处不同步 → 又会出现 navigateTo 跳 tab 页失败、控制台刷红。
with open(os.path.join(ROOT, "config", "tabPages.js"), "r", encoding="utf-8") as fh:
    _tab_src = fh.read()
_listed = re.findall(r"^\s*'(/[^']+)',?\s*$", _tab_src, re.M)
with open(os.path.join(ROOT, "app.json"), "r", encoding="utf-8") as fh:
    _tab_app = json.load(fh)
_actual = ["/" + str(i.get("pagePath", "")) for i in ((_tab_app.get("tabBar") or {}).get("list") or [])]
if _listed != _actual:
    add_err("config/tabPages.js 与 app.json tabBar 不一致：\n      文件=%s\n      app=%s" % (_listed, _actual))
else:
    add_check("tabBar 页清单与 app.json 一致（%d 项）" % len(_actual))

# ---------- 定位权限说明 ≤30 字（2026-11-02 真机 80058）----------
# 微信对 permission.scope.userLocation.desc 有**硬限制 30 个字**，超了直接拒绝上传：
#   "desc of scope.userLocation exceeds 30, word count: 32"
# 这条错误只有在真机调试/上传时才出现，本地编译和门禁都看不出来，所以在这里挡一次。
with open(os.path.join(ROOT, "app.json"), "r", encoding="utf-8") as fh:
    _app = json.load(fh)
_desc = (((_app.get("permission") or {}).get("scope.userLocation") or {}).get("desc") or "")
if len(_desc) > 30:
    add_err("app.json 的 scope.userLocation.desc 超过 30 字（微信 80058，上传会被拒）：当前 %d 字" % len(_desc))
else:
    add_check("定位权限说明 ≤30 字（当前 %d 字）" % len(_desc))

# ---------- 推送跳转页与 config.SUBSCRIBE.PAGE 一致（2026-11-03）----------
# 定时推送发生在两个**独立云函数**里（reminder-scanner 造任务、push-sender 发任务），
# 它们没有 lib/ 也没有打包 config/，只能写字面量。写死本身不可避免，但**漂移可以挡**：
# 改了 config 的 PAGE 而忘了改云函数，用户点通知就会跳到不存在的页。
_sub_page = ""
try:
    with open(os.path.join(ROOT, "config", "index.js"), "r", encoding="utf-8") as _fh:
        _m = re.search(r"PAGE:\s*'([^']+)'", _fh.read())
    _sub_page = _m.group(1) if _m else ""
except Exception:
    _sub_page = ""
if not _sub_page:
    add_err("config/index.js 里找不到 SUBSCRIBE.PAGE（推送跳转页）")
else:
    _page_bad = []
    for _fn in ("reminder-scanner", "push-sender"):
        _p = os.path.join(ROOT, "cloudfunctions", _fn, "index.js")
        try:
            with open(_p, "r", encoding="utf-8") as _fh:
                _src = _fh.read()
        except Exception:
            _page_bad.append(_fn + "(文件读不到)")
            continue
        if ("'" + _sub_page + "'") not in _src and ('"' + _sub_page + '"') not in _src:
            _page_bad.append(_fn)
    if _page_bad:
        add_err("推送跳转页与 config.SUBSCRIBE.PAGE(%s) 不一致：%s —— 点通知会跳到错误页面" %
                (_sub_page, "、".join(_page_bad)))
    else:
        add_check("推送跳转页与 config.SUBSCRIBE.PAGE 一致（%s，2 个云函数）" % _sub_page)

# ---------- 汇总 ----------
print("=" * 60)
print("通过 %d 项检查" % len(checks))
if warns:
    print("\n[警告 %d]" % len(warns))
    for w in warns:
        print("  - " + w)
if errors:
    print("\n[错误 %d]" % len(errors))
    for e in errors:
        print("  - " + e)
print("=" * 60)
print("结果:", "失败" if errors else "全部通过")
sys.exit(1 if errors else 0)
