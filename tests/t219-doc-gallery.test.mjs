// #219: picture grid and captions of library documents.
//  - groupDocFigures(html): adjacent picture paragraphs → .ot-doc-gallery of .ot-doc-fig with figcaption; single
//    pictures, tables, mixed paragraphs untouched; captions from the italic line (else a non-file-name alt);
//    attributes moved verbatim; idempotent. Fed with real marked output (DOMPurify stubbed as in t215).
//  - wiring: LibraryView runs it after rewriteDocImages; CSS grid rules scoped to the reading pane only.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { altCaption, groupDocFigures, parseFigureParagraph } from '../src/shared/doc-gallery.mjs'
import { rewriteDocImages } from '../src/shared/doc-image-path.mjs'

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

let mdWork = ''
let mdRenderer = null
async function realMarkdown(text) {
  if (!mdRenderer) {
    const pkg = new URL('../', import.meta.url).pathname
    mdWork = mkdtempSync(join(tmpdir(), 'ekko-t219-md-'))
    writeFileSync(join(mdWork, 'purify.mjs'), 'export default { addHook() {}, sanitize: html => String(html) }\n')
    writeFileSync(join(mdWork, 'entry.jsx'), `export { renderChatMarkdown } from ${JSON.stringify(join(pkg, 'src/client/components/LocalFilePreview.jsx'))}\n`)
    await build({
      entryPoints: [join(mdWork, 'entry.jsx')], outfile: join(mdWork, 'b.mjs'), bundle: true, format: 'esm', platform: 'node', jsx: 'automatic',
      loader: { '.css': 'text' }, alias: { dompurify: join(mdWork, 'purify.mjs') }, nodePaths: [join(pkg, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
      banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    })
    mdRenderer = (await import(pathToFileURL(join(mdWork, 'b.mjs')).href)).renderChatMarkdown
  }
  return mdRenderer(text)
}
after(() => { if (mdWork) rmSync(mdWork, { recursive: true, force: true }) })

/** The pipeline of LibraryView: marked → rewriteDocImages(baseDir) → groupDocFigures. */
async function pipeline(text, baseDir = '/repo/docs') {
  return groupDocFigures(rewriteDocImages(await realMarkdown(text), baseDir).html)
}
const galleries = html => [...html.matchAll(/<div class="ot-doc-gallery" data-count="(\d+)">/g)].map(m => Number(m[1]))
const srcs = html => [...html.matchAll(/<img data-local-src="([^"]+)"/g)].map(m => m[1])

test('#219 a single picture is not grouped (no caption → HTML unchanged)', async () => {
  const before = rewriteDocImages(await realMarkdown('前文\n\n![./a.png](./a.png)\n\n后文'), '/repo/docs').html
  const { html, groups } = groupDocFigures(before)
  assert.equal(html, before)
  assert.deepEqual(groups, [])
})

test('#219 a single picture with a caption becomes a lone figure, not a gallery (keeps the 80vh single size)', async () => {
  const { html, groups } = await pipeline('![a](./a.png)\n*图 1：说明*')
  assert.deepEqual(groups, [])
  assert.equal(galleries(html).length, 0)
  assert.match(html, /^<figure class="ot-doc-fig ot-doc-fig--single"><img data-local-src="\/repo\/docs\/a\.png" alt="a"><figcaption>图 1：说明<\/figcaption><\/figure>/)
})

test('#219 adjacent 2 / 3 / 4 pictures (one per line, or blank lines between) form one gallery in document order', async () => {
  for (const n of [2, 3, 4]) {
    const names = Array.from({ length: n }, (_, i) => `p${i}.png`)
    for (const sep of ['\n', '\n\n', '\n\n\n']) {
      const { html, groups } = await pipeline(`# T\n\n${names.map(f => `![](./${f})`).join(sep)}\n\n尾段`)
      assert.deepEqual(galleries(html), [n], `n=${n} sep=${JSON.stringify(sep)}`)
      assert.equal(groups[0].count, n)
      assert.deepEqual(srcs(html), names.map(f => `/repo/docs/${f}`), 'order kept')
      assert.equal((html.match(/<figure class="ot-doc-fig">/g) || []).length, n)
      assert.doesNotMatch(html, /<p>\s*<img/, 'no picture left in a paragraph')
      assert.match(html, /<p>尾段<\/p>/)
    }
  }
  // Two pictures on the same line, separated by a space.
  assert.deepEqual(galleries((await pipeline('![](./f.png) ![](./g.png)')).html), [2])
})

test('#219 a paragraph, heading, code block or table between pictures splits them into separate groups', async () => {
  const { html, groups } = await pipeline('![](./a.png)\n![](./b.png)\n\n说明段落\n\n![](./c.png)\n\n![](./d.png)\n\n![](./e.png)\n\n## 小节\n\n![](./f.png)\n\n```\ncode\n```\n\n![](./g.png)')
  assert.deepEqual(galleries(html), [2, 3])
  assert.deepEqual(groups.map(g => g.count), [2, 3])
  assert.match(html, /<p><img data-local-src="\/repo\/docs\/f\.png" alt=""><\/p>/, 'lone f untouched')
  assert.deepEqual(srcs(html), ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(x => `/repo/docs/${x}.png`))
})

test('#219 captions: italic line wins over alt, alt used when it is not a file name, never duplicated or lost', async () => {
  const { html, groups } = await pipeline('![现状：无方案](./a.png)\n*图 1：现状*\n![A 三态：空闲 / 运行中 / 等待确认](./b.png)\n![./c.png](./c.png)\n![d.png](./d.png)\n![](./e.png)\n_图 5：斜体下划线_')
  assert.deepEqual(groups, [{ count: 5, captions: ['图 1：现状', 'A 三态：空闲 / 运行中 / 等待确认', '', '', '图 5：斜体下划线'] }])
  const caps = [...html.matchAll(/<figcaption>([^<]*)<\/figcaption>/g)].map(m => m[1])
  assert.deepEqual(caps, ['图 1：现状', 'A 三态：空闲 / 运行中 / 等待确认', '图 5：斜体下划线'])
  assert.equal((html.match(/图 1：现状/g) || []).length, 1, 'the italic line moved into the caption, not copied')
  assert.doesNotMatch(html, /<em>/)
  assert.match(html, /alt="现状：无方案"/, 'alt kept on the img')
})

test('#219 italic lines that are not captions are not taken: alone, before a picture, a second one, with other text', async () => {
  const alone = await pipeline('![](./a.png)\n\n*图注被空行隔开：普通段落*\n\n![](./b.png)\n\n*just italic*')
  assert.deepEqual(galleries(alone.html), [], 'italic paragraph between = not grouped across it')
  assert.match(alone.html, /<p><em>图注被空行隔开：普通段落<\/em><\/p>/)
  assert.match(alone.html, /<p><em>just italic<\/em><\/p>/)
  // Italic before the first picture / two italics for one picture / text in the paragraph → not a picture paragraph.
  assert.equal(parseFigureParagraph('<em>x</em><br><img src="a">'), null)
  assert.equal(parseFigureParagraph('<img src="a"><br><em>x</em><br><em>y</em>'), null)
  assert.equal(parseFigureParagraph('看图 <img src="a">'), null)
  assert.equal(parseFigureParagraph('<img src="a"><strong>x</strong>'), null)
  assert.equal(parseFigureParagraph('<em>only</em>'), null)
  assert.equal(parseFigureParagraph(''), null)
  const mixed = await pipeline('看这两张：![](./a.png) ![](./b.png)')
  assert.deepEqual(galleries(mixed.html), [], 'pictures inside running text stay inline')
})

test('#219 pictures in tables, lists and quotes are not grouped; table cells keep their img', async () => {
  const { html, groups } = await pipeline('| 图 | 说明 |\n|---|---|\n| ![t1](./t1.png) | a |\n| ![t2](./t2.png) | b |\n\n- ![l1](./l1.png)\n- ![l2](./l2.png)\n\n> ![q1](./q1.png)\n>\n> ![q2](./q2.png)')
  assert.deepEqual(groups, [])
  assert.match(html, /<td><img data-local-src="\/repo\/docs\/t1\.png" alt="t1"><\/td>/)
  assert.match(html, /<td><img data-local-src="\/repo\/docs\/t2\.png" alt="t2"><\/td>/)
  assert.doesNotMatch(html, /ot-doc-fig/)
})

test('#219 attributes moved verbatim (data-local-src, data-local-path, alt, remote src, placeholders) and idempotent', async () => {
  const raw = '<p><img data-local-src="/r/a b.png" alt="A &amp; &quot;B&quot;"><br><em>图 <code>x</code></em></p>\n<p><img src="https://x.io/r.png" alt="r" referrerpolicy="no-referrer"></p>\n<p><img data-local-path="/r/c.png" class="ot-local-img" alt="c.png"></p>\n<p><span class="ot-local-img-error" data-testid="doc-image-unresolved" title="../x.png">图片无法显示：../x.png（路径越出文档目录）</span></p>'
  const { html, groups } = groupDocFigures(raw)
  assert.equal(groups[0].count, 4)
  for (const piece of ['<img data-local-src="/r/a b.png" alt="A &amp; &quot;B&quot;">', '<img src="https://x.io/r.png" alt="r" referrerpolicy="no-referrer">', '<img data-local-path="/r/c.png" class="ot-local-img" alt="c.png">', 'data-testid="doc-image-unresolved"']) {
    assert.ok(html.includes(piece), piece)
  }
  assert.ok(html.includes('<figcaption>图 <code>x</code></figcaption>'), 'caption inner HTML kept')
  assert.ok(html.includes('<figcaption>A &amp; &quot;B&quot;</figcaption>') === false, 'italic caption wins over alt')
  assert.equal(groupDocFigures(html).html, html, 'idempotent')
  const md = (await pipeline('![a](./a.png)\n![b](./b.png)\n*图 2*')).html
  assert.equal(groupDocFigures(md).html, md)
  assert.deepEqual(groupDocFigures('').groups, [])
  assert.equal(groupDocFigures(null).html, '')
})

test('#219 an alt holding markup becomes caption text, never a tag (< > escaped, entities kept)', async () => {
  const { html, groups } = await pipeline('![<img src=x onerror=alert(1)>](./a.png)\n![b](./b.png)')
  assert.equal(groups[0].count, 2)
  const cap = /<figcaption>([^]*?)<\/figcaption>/.exec(html)[1]
  assert.match(cap, /&lt;img/)
  assert.doesNotMatch(cap, /<img/)
  assert.equal(altCaption('<img alt="a &lt;b&gt; &amp; c">'), 'a &lt;b&gt; &amp; c', 'existing entities not escaped twice')
  assert.equal(altCaption('<img alt="<script>x</script>">'), '&lt;script&gt;x&lt;/script&gt;')
})

test('#219 altCaption: file names and paths are not captions', () => {
  assert.equal(altCaption('<img alt="四方案总览">'), '四方案总览')
  assert.equal(altCaption('<img alt="./A.png">'), '')
  assert.equal(altCaption('<img alt="A-desktop-dark.png">'), '')
  assert.equal(altCaption('<img alt="/srv/pics/a">'), '')
  assert.equal(altCaption('<img alt="">'), '')
  assert.equal(altCaption('<img src="a">'), '')
  assert.equal(altCaption('<span>x</span>'), '')
})

test('#219 the real design document (CHIEF-VISUALS.md) groups into galleries in document order', async () => {
  const text = read('docs/design/chief-visuals/CHIEF-VISUALS.md')
  const total = (text.match(/!\[[^\]]*\]\(\.\/[^)]+\)/g) || []).length
  const { html, groups } = await pipeline(text, '/repo/docs/design/chief-visuals')
  assert.equal(srcs(html).length, total, 'no picture lost')
  assert.ok(groups.length >= 4, `galleries: ${groups.map(g => g.count)}`)
  assert.ok(groups.every(g => g.count >= 2 && g.captions.every(Boolean)), 'every picture there has a caption from its alt')
})

test('#219 wiring: LibraryView groups after rewriteDocImages; CSS scoped to the reading pane, chat untouched', () => {
  const view = read('src/client/components/LibraryView.jsx')
  assert.match(view, /groupDocFigures\(rewriteDocImages\(renderChatMarkdown\(text \|\| '（空文档）'\), baseDir\)\.html\)\.html/)
  assert.match(view, /import \{ groupDocFigures \} from '\.\.\/\.\.\/shared\/doc-gallery\.mjs'/)
  for (const f of ['src/client/components/ChatPane.jsx', 'src/client/components/LocalFilePreview.jsx', 'src/client/local-files.js']) {
    assert.doesNotMatch(read(f), /groupDocFigures|ot-doc-gallery/, `${f} does not group`)
  }
  const css = read('src/client/styles.css')
  const rules = css.split('\n').filter(l => /ot-doc-gallery|ot-doc-fig/.test(l) && /\{/.test(l))
  assert.ok(rules.length >= 6)
  for (const l of rules) assert.match(l, /^\s*\.ot-lib-doc \.ot-doc-md /, l)
  assert.match(css, /\.ot-lib-doc \.ot-doc-md \{ container: ot-doc-body \/ inline-size; \}/)
  assert.doesNotMatch(css, /container: ot-lib-doc|@container ot-lib-doc/, 'the container is the body (76ch), not the pane')
  assert.match(css, /@container ot-doc-body \(min-width: 760px\) \{\n\s+\.ot-lib-doc \.ot-doc-md \.ot-doc-gallery:not\(\[data-count="2"\]\) \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/)
  assert.match(css, /@media \(max-width: 639\.98px\) \{\n\s+\.ot-lib-doc \.ot-doc-md \.ot-doc-gallery \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(css, /\.ot-doc-gallery \.ot-doc-fig \.ot-local-img \{ width: auto; max-width: 100%; height: auto; max-height: 60vh; object-fit: contain; align-self: center; \}/)
  assert.match(css, /\.ot-lib-doc \.ot-doc-md \.ot-local-img \{ max-height: 80vh;/, 'a single picture keeps 80vh')
  assert.match(css, /\.ot-lib-doc \.ot-doc-md td img, \.ot-lib-doc \.ot-doc-md th img \{ max-width: 100%;[^}]*height: auto; max-height: 220px; object-fit: contain; \}/)
  assert.doesNotMatch(rules.join('\n'), /#[0-9a-f]{3,8}\b/i, 'tokens only, no colour literals')
})
