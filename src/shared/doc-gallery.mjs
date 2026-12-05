// #219: picture groups of a library document. Adjacent pictures of a Markdown document are shown as a grid of
// figures with captions instead of a single column the reader has to scroll through. Pure string post-processing of
// the sanitized HTML that rewriteDocImages has produced (marked gfm+breaks → DOMPurify: double-quoted attributes);
// it runs before the HTML reaches the DOM, so enhanceLocalMedia hydrates the moved <img> tags as before.

const IMG_RE = /^<img\b[^>]*>/i
// The failure placeholder rewriteDocImages writes in place of an image it cannot resolve; it stands for that image.
const IMG_ERROR_RE = /^<span class="ot-local-img-error"[^>]*>[^<]*<\/span>/i
const BR_RE = /^<br\s*\/?>/i
const SPACE_RE = /^(?:\s|&nbsp;)+/i
const CAPTION_RE = /^<(em|i)>([\s\S]*?)<\/\1>/i
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|heic|ico|tiff?)$/i

function attrOf(tag, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(` ${tag.slice(4)}`)
  return m ? m[1] : ''
}

/**
 * Text of an image's alt attribute when it reads as a caption, HTML-escaped (< and > always escaped, entities kept)
 * so it is safe to place as element text: empty,
 * `./…`-style and absolute paths and file names with an image extension are not captions.
 */
export function altCaption(imgTag) {
  if (!IMG_RE.test(imgTag)) return ''
  const alt = attrOf(imgTag, 'alt').trim()
  if (!alt || alt.includes('./') || /^(?:\/|[A-Za-z]:[\\/]|file:)/i.test(alt) || IMAGE_EXT_RE.test(alt)) return ''
  // The alt becomes element text of <figcaption>, inserted later without another sanitizer pass. Whether a serializer
  // escapes < and > inside attribute values depends on the engine (older WebKit only escapes & and "), so they are
  // escaped here; existing &…; entities are left as they are (no second &amp;).
  return alt.replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Splits the inner HTML of one <p> into picture items, or returns null when the paragraph holds anything besides
 * pictures (<img> / failure placeholder), <br>, white space and an italic line (<em>/<i>) directly after a picture.
 * An italic line becomes the caption of the picture before it; an italic line with no picture before it, a second
 * italic line for the same picture, or any other text means "not a picture paragraph".
 */
export function parseFigureParagraph(inner) {
  let rest = String(inner || '')
  const items = []
  while (rest) {
    let m
    if ((m = SPACE_RE.exec(rest)) || (m = BR_RE.exec(rest))) { rest = rest.slice(m[0].length); continue }
    if ((m = IMG_RE.exec(rest)) || (m = IMG_ERROR_RE.exec(rest))) {
      items.push({ media: m[0], caption: '' })
      rest = rest.slice(m[0].length)
      continue
    }
    if ((m = CAPTION_RE.exec(rest))) {
      const last = items[items.length - 1]
      if (!last || last.caption) return null
      const text = m[2].trim()
      if (!text) return null
      last.caption = text
      rest = rest.slice(m[0].length)
      continue
    }
    return null
  }
  return items.length ? items : null
}

function figureHtml(item, single = false) {
  const caption = item.caption || altCaption(item.media)
  const cls = single ? 'ot-doc-fig ot-doc-fig--single' : 'ot-doc-fig'
  return `<figure class="${cls}">${item.media}${caption ? `<figcaption>${caption}</figcaption>` : ''}</figure>`
}

/**
 * Groups the pictures of document HTML (already through rewriteDocImages).
 * - A top-level <p> holding only pictures (+ an optional italic caption after each) is a picture paragraph; marked
 *   puts pictures written on consecutive lines into one <p> joined by <br>, and pictures separated by a blank line
 *   into consecutive <p>s. Consecutive picture paragraphs (only white space between them) form one run.
 * - A run of 2+ pictures becomes `<div class="ot-doc-gallery" data-count="N">` of `<figure class="ot-doc-fig">`,
 *   each with a `<figcaption>` when it has a caption (the italic line wins; otherwise an alt that is not a file
 *   name). A run of 1 picture is left as it is, unless it has a caption: then it becomes a lone
 *   `<figure class="ot-doc-fig ot-doc-fig--single">` (no gallery, full-size like any single picture).
 * - The <img> tags are moved verbatim (data-local-src / data-local-path / alt / src kept), so the lightbox gallery
 *   (document order of [data-local-path]) is unchanged. Pictures inside tables, lists, quotes or with other text in
 *   the paragraph are not touched. Running it twice gives the same HTML.
 * Returns { html, groups: [{ count, captions }] } (groups: the galleries made, in document order).
 */
export function groupDocFigures(html) {
  const src = String(html || '')
  const groups = []
  // Top-level paragraphs only: a <p> inside <li>, <blockquote> or <td> is preceded by its opening tag, which the
  // depth scan below tracks.
  const tokenRe = /<(\/?)(p|li|ul|ol|blockquote|table|td|th|figure|div|details)\b[^>]*>/gi
  const paras = []
  let depth = 0
  let open = null
  let m
  while ((m = tokenRe.exec(src))) {
    const closing = m[1] === '/'
    const tag = m[2].toLowerCase()
    if (tag === 'p') {
      if (!closing && depth === 0) open = { start: m.index, innerStart: m.index + m[0].length, plain: /^<p>$/i.test(m[0]) }
      else if (closing && open) {
        paras.push({ ...open, innerEnd: m.index, end: m.index + m[0].length })
        open = null
      }
      continue
    }
    depth = Math.max(0, depth + (closing ? -1 : 1))
  }
  const parsed = paras.map(p => ({ ...p, items: p.plain ? parseFigureParagraph(src.slice(p.innerStart, p.innerEnd)) : null }))
  let out = ''
  let cursor = 0
  for (let i = 0; i < parsed.length; i++) {
    if (!parsed[i].items) continue
    let j = i
    while (j + 1 < parsed.length && parsed[j + 1].items && !src.slice(parsed[j].end, parsed[j + 1].start).trim()) j++
    const run = parsed.slice(i, j + 1)
    const items = run.flatMap(p => p.items)
    let replacement = null
    if (items.length >= 2) {
      replacement = `<div class="ot-doc-gallery" data-count="${items.length}">${items.map(it => figureHtml(it)).join('')}</div>`
      groups.push({ count: items.length, captions: items.map(it => it.caption || altCaption(it.media)) })
    } else if (items[0].caption || altCaption(items[0].media)) {
      replacement = figureHtml(items[0], true)
    }
    if (replacement !== null) {
      out += src.slice(cursor, run[0].start) + replacement
      cursor = run[run.length - 1].end
    }
    i = j
  }
  out += src.slice(cursor)
  return { html: out, groups }
}
