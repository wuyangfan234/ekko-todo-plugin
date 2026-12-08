import json, sys, glob, time
from playwright.sync_api import sync_playwright

# #240 render evidence driver. Start the server first (fresh fixture each run, the desktop pass approves / rejects):
#   node scripts/render-evidence/t240/real-rpc-render-server.mjs <repoRoot> 18240
#   python3 scripts/render-evidence/t240/drive.py desktop|phone <outDir>
# Needs the Python playwright package; uses an installed headless shell under ~/Library/Caches/ms-playwright when present.
import os
BASE = os.environ.get('T240_BASE', 'http://127.0.0.1:18240/')
OUT = (sys.argv[2] if len(sys.argv) > 2 else '.').rstrip('/') + '/'
exe = glob.glob(os.path.expanduser('~/Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell'))
exe = exe[0] if exe else None
results = []
MODE = sys.argv[1] if len(sys.argv) > 1 else 'desktop'
def check(name, cond, val):
    results.append(('PASS' if cond else 'FAIL', name, val))
    print(('PASS' if cond else 'FAIL'), name, '::', json.dumps(val, ensure_ascii=False))

ROWS_JS = """() => [...document.querySelectorAll('[data-testid^="memory-row-"]')].map(r => ({
  id: r.getAttribute('data-testid').slice(11), status: r.dataset.status,
  title: r.querySelector('strong')?.textContent,
  badge: r.querySelector('[data-testid^="memory-status-mem"]')?.textContent || '',
  note: r.querySelector('[data-testid^="memory-status-note-"]')?.textContent || '',
  approveBtn: Boolean(r.querySelector('[data-testid^="btn-approve-memory-"]')),
  rejectBtn: Boolean(r.querySelector('[data-testid^="btn-reject-memory-"]')),
  msg: r.querySelector('[data-testid^="memory-review-msg-"]')?.textContent || '' }))"""
FILTER_JS = """() => [...document.querySelectorAll('[data-testid^="memory-status-filter-"]')].map(b => b.textContent + (b.classList.contains('is-active') ? '*' : ''))"""
STATE_JS = """async () => { const j = await (await fetch('/rpc/get-state', { method: 'POST', body: '{}' })).json(); return j.out }"""
OVERFLOW_JS = """(sel) => { const root = document.querySelector(sel); const de = document.documentElement;
  const over = root ? [...root.querySelectorAll('*')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > innerWidth + 0.5 }).map(e => (e.className || e.tagName) + '') .slice(0, 8) : ['no root'];
  const clipped = root ? [...root.querySelectorAll('.ot-mem-status-note,.ot-mem-review-msg,.ot-card-skill-desc,.ot-card-skill-path,.ot-card-skills-empty,.ot-mem-item')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className).slice(0, 8) : [];
  return { innerWidth, docScroll: de.scrollWidth, docClient: de.clientWidth, bodyScroll: document.body.scrollWidth, outside: over, clipped } }"""

def open_memory(page):
    if page.locator('[data-testid="btn-mobile-sidebar"]:visible').count():
        page.locator('[data-testid="btn-mobile-sidebar"]').click(); page.wait_for_timeout(400)
        page.locator('[data-testid="btn-open-more-nav"]:visible').first.click(); page.wait_for_timeout(400)
        if page.locator('[data-testid="btn-open-settings"]:visible').count(): page.locator('[data-testid="btn-open-settings"]:visible').first.click()
        else: page.get_by_text('配置中心').locator('visible=true').first.click()
    else:
        page.locator('[data-testid="btn-open-settings"]:visible').first.click()
    page.click('[data-testid="settings-tab-chief"]')
    page.wait_for_selector('[data-testid="memory-status-filter"]')
    page.locator('[data-testid="memory-status-filter"]').scroll_into_view_if_needed()
    page.evaluate("() => document.activeElement && document.activeElement.blur()")

def mem_card(page):
    return page.locator('.ot-setting-card', has=page.locator('[data-testid="memory-status-filter"]'))

def open_card(page, todo_id):
    page.locator(f'[data-testid="card-{todo_id}"]').first.click()
    page.wait_for_selector('[data-testid="card-skills"] .ot-card-skill, [data-testid="card-skills-no-worktree"], [data-testid="card-skills-empty"], [data-testid="card-skills-error"]')
    page.locator('[data-testid="card-skills"]').scroll_into_view_if_needed()
    page.evaluate("() => document.activeElement && document.activeElement.blur()")

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
    if MODE == 'desktop':
        # ---------- desktop ----------
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        page.goto(BASE + '?v=after')
        page.wait_for_function('window.__mounted === true || window.__errors.length > 0')
        st = page.evaluate(STATE_JS)
        byTitle = {m['title']: m for m in st['memories']}
        cards = {t['title']: t for t in st['todos']}
        card = cards['无限模式 B-6：UI 露出']; gone = cards['已合并的卡（工作树已清理）']
        p1 = byTitle['styles.css 尾部：极光区块必须最后']['id']; p2 = byTitle['mini-dom 断言只比字符串']['id']
        open_memory(page)
        rows0 = page.evaluate(ROWS_JS); f0 = page.evaluate(FILTER_JS)
        print('ROWS0', json.dumps(rows0, ensure_ascii=False)); print('FILTER0', f0)
        check('① filter counts 全部/待审/已驳回', f0 == ['全部 5*', '待审 2', '已驳回 1'], f0)
        check('① pending rows first', [r['status'] for r in rows0] == ['pending', 'pending', 'approved', 'rejected', 'approved'], [r['status'] for r in rows0])
        check('① badges', [r['badge'] for r in rows0] == ['待审', '待审', '', '已驳回', ''], [r['badge'] for r in rows0])
        check('① pending note names card', all(f"卡片 #{card['number']} 里写入" in r['note'] for r in rows0[:2]), rows0[0]['note'])
        check('① rejected note', rows0[3]['note'] == '已驳回：原文保留，不会进入提示词。', rows0[3]['note'])
        check('① buttons only on pending', [(r['approveBtn'], r['rejectBtn']) for r in rows0] == [(True, True), (True, True), (False, False), (False, False), (False, False)], None)
        check('① DOM statuses == server', {r['id']: r['status'] for r in rows0} == {m['id']: m['status'] for m in st['memories']}, None)
        mem_card(page).screenshot(path=OUT + 'shot1-memory-pending-desktop.png')
        page.click('[data-testid="memory-status-filter-pending"]')
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        rowsP = page.evaluate(ROWS_JS)
        check('① 待审 filter: count == rows', len(rowsP) == 2 and page.evaluate(FILTER_JS)[1] == '待审 2*', [r['id'] for r in rowsP])
        mem_card(page).screenshot(path=OUT + 'shot1b-memory-pending-filter-desktop.png')

        # ---------- approve ----------
        calls_before = len(page.evaluate('window.__calls'))
        page.click(f'[data-testid="btn-approve-memory-{p1}"]')
        page.wait_for_selector(f'[data-testid="memory-review-msg-{p1}"]')
        page.wait_for_timeout(300)
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        calls = page.evaluate('window.__calls')[calls_before:]
        save_calls = [c for c in calls if c['name'] == 'save-memory']
        check('② RPC input is exactly {id,status}', save_calls == [{'name': 'save-memory', 'input': {'id': p1, 'status': 'approved'}}], save_calls)
        st2 = page.evaluate(STATE_JS)
        srv = {m['id']: m['status'] for m in st2['memories']}
        check('② server status after approve', srv[p1] == 'approved' and srv[p2] == 'pending', srv)
        rows1 = page.evaluate(ROWS_JS); f1 = page.evaluate(FILTER_JS)
        msg = page.text_content(f'[data-testid="memory-review-msg-{p1}"]')
        print('ROWS1', json.dumps(rows1, ensure_ascii=False)); print('FILTER1', f1, 'MSG', msg)
        check('② filter counts after approve', f1 == ['全部 5', '待审 1*', '已驳回 1'], f1)
        check('② approved row left 待审 list', [r['id'] for r in rows1] == [p2], [r['id'] for r in rows1])
        check('② row-level message', msg == '已批准「styles.css 尾部：极光区块必须最后」：下一轮起进入提示词。', msg)
        check('② toast', ['记忆已批准', 'success'] in page.evaluate('window.__notes'), page.evaluate('window.__notes'))
        mem_card(page).screenshot(path=OUT + 'shot2-after-approve-pending-filter-desktop.png')
        page.click('[data-testid="memory-status-filter-all"]')
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        rowsA = page.evaluate(ROWS_JS)
        r1 = [r for r in rowsA if r['id'] == p1][0]
        check('② in 全部 the approved row has no badge, no buttons, keeps its message', r1['badge'] == '' and not r1['approveBtn'] and r1['msg'].startswith('已批准'), r1)
        mem_card(page).screenshot(path=OUT + 'shot2b-after-approve-all-desktop.png')
        # reject p2 → 已驳回 filter
        page.click(f'[data-testid="btn-reject-memory-{p2}"]')
        page.wait_for_selector(f'[data-testid="memory-review-msg-{p2}"]')
        page.wait_for_timeout(300)
        page.click('[data-testid="memory-status-filter-rejected"]')
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        rowsR = page.evaluate(ROWS_JS); fR = page.evaluate(FILTER_JS)
        st3 = page.evaluate(STATE_JS)
        check('② reject: server rejected, row visible under 已驳回', {m['id']: m['status'] for m in st3['memories']}[p2] == 'rejected' and p2 in [r['id'] for r in rowsR] and fR[2] == '已驳回 2*', {'filters': fR, 'rows': [r['id'] for r in rowsR]})
        mem_card(page).screenshot(path=OUT + 'shot2c-after-reject-rejected-filter-desktop.png')
        page.keyboard.press('Escape')
        page.wait_for_timeout(300)

        # ---------- card skills ----------
        open_card(page, card['id'])
        skills = page.evaluate("""() => ({ head: document.querySelector('.ot-card-skills-head')?.textContent,
          items: [...document.querySelectorAll('[data-testid^="card-skill-"]')].map(e => ({ name: e.querySelector('.ot-card-skill-name').textContent, desc: e.querySelector('.ot-card-skill-desc').textContent, path: e.querySelector('.ot-card-skill-path').textContent })) })""")
        srvSkills = page.evaluate(f"""async () => (await (await fetch('/rpc/list-card-skills', {{ method: 'POST', body: JSON.stringify({{ todoId: '{card['id']}' }}) }})).json()).out""")
        print('SKILLS DOM', json.dumps(skills, ensure_ascii=False)); print('SKILLS RPC', json.dumps(srvSkills, ensure_ascii=False))
        check('③ skills DOM == RPC', [(i['name'], i['path']) for i in skills['items']] == [(s['name'], s['path']) for s in srvSkills['skills']] and skills['head'] == f"本卡技能（{len(srvSkills['skills'])} 个）", skills['head'])
        check('③ empty description placeholder', skills['items'][-1]['desc'] == '（没有写描述）', skills['items'][-1])
        page.locator('.ot-drawer, [role="dialog"]').last.screenshot(path=OUT + 'shot3-card-skills-desktop.png')
        page.keyboard.press('Escape'); page.wait_for_timeout(300)
        open_card(page, gone['id'])
        gtxt = page.text_content('[data-testid="card-skills-no-worktree"]')
        check('③ removed worktree is said so', bool(gtxt) and gtxt.startswith('本卡工作树已不存在（合并或清理后会删除）：') and gtxt.endswith('，无法列出技能。'), gtxt)
        page.locator('.ot-drawer, [role="dialog"]').last.screenshot(path=OUT + 'shot3b-card-no-worktree-desktop.png')
        check('desktop page errors', page.evaluate('window.__errors') == [], page.evaluate('window.__errors'))
        page.close()

    if MODE == 'phone':
        # ---------- phone 390 ----------
        ctx = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
        page = ctx.new_page()
        page.goto(BASE + '?v=after')
        page.wait_for_function('window.__mounted === true || window.__errors.length > 0')
        st = page.evaluate(STATE_JS)
        open_memory(page)
        page.click('[data-testid="memory-status-filter-all"]')
        ov = page.evaluate(OVERFLOW_JS, '.ot-setting-card:has([data-testid="memory-status-filter"])')
        print('PHONE MEMORY', json.dumps(ov, ensure_ascii=False))
        check('⑤ phone memory: no horizontal overflow', ov['docScroll'] <= ov['docClient'] and ov['bodyScroll'] <= ov['innerWidth'] and ov['outside'] == [] and ov['clipped'] == [], ov)
        geo = page.evaluate("""() => [...document.querySelectorAll('.ot-mem-item')].map(r => ({ row: Math.round(r.getBoundingClientRect().width), text: Math.round(r.firstElementChild.getBoundingClientRect().width) }))""")
        print('PHONE ROW GEOMETRY', json.dumps(geo))
        check('⑤ phone memory: row text uses the row width (switches on their own line)', all(g['text'] >= 0.8 * (g['row'] - 22) for g in geo), geo)
        mem_card(page).screenshot(path=OUT + 'shot5-phone-memory.png')
        page.keyboard.press('Escape'); page.wait_for_timeout(300)
        card = [t for t in st['todos'] if t['title'] == '无限模式 B-6：UI 露出'][0]
        if page.locator(f'[data-testid="card-{card["id"]}"]').count() == 0 or not page.locator(f'[data-testid="card-{card["id"]}"]').first.is_visible():
            for sel in ['button:has-text("看板")', '[data-testid="mobile-pane-board"]']:
                if page.locator(sel).count():
                    page.locator(sel).first.click(); page.wait_for_timeout(300); break
        for lane in ['board-lane-tab-building', 'board-lane-tab-doing', 'board-lane-tab-active']:
            if page.locator(f'[data-testid="{lane}"]').count():
                page.locator(f'[data-testid="{lane}"]').click(); page.wait_for_timeout(200)
        if not page.locator(f'[data-testid="card-{card["id"]}"]').first.is_visible():
            tabs = page.locator('[data-testid^="board-lane-tab-"]')
            for i in range(tabs.count()):
                tabs.nth(i).click(); page.wait_for_timeout(200)
                if page.locator(f'[data-testid="card-{card["id"]}"]').first.is_visible(): break
        open_card(page, card['id'])
        ov2 = page.evaluate(OVERFLOW_JS, '[data-testid="card-skills"]')
        print('PHONE SKILLS', json.dumps(ov2, ensure_ascii=False))
        check('⑤ phone skills: no horizontal overflow', ov2['docScroll'] <= ov2['docClient'] and ov2['outside'] == [] and ov2['clipped'] == [], ov2)
        page.locator('[data-testid="card-skills"]').screenshot(path=OUT + 'shot5b-phone-card-skills.png')
        check('phone page errors', page.evaluate('window.__errors') == [], page.evaluate('window.__errors'))
    browser.close()

fails = [r for r in results if r[0] == 'FAIL']
print(f'SUMMARY {len(results) - len(fails)}/{len(results)}')
sys.exit(1 if fails else 0)
