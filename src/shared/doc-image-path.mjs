// #215: images of a library document. A Markdown file kept in a repository can only point at its pictures with a
// relative path (an absolute personal path is refused by the repository's own checks), while the reader runs in a
// page whose origin knows nothing of the host disk. Every <img src> of a document is therefore resolved against the
// document's base directory (documents.base_dir) before the HTML reaches the DOM.

/** Collapses `.` and `..` of a `/`-separated absolute path; returns '' when `..` climbs above the root. */
export function normalizePosixPath(path) {
  const raw = String(path || '').replace(/\\/g, '/')
  const drive = /^[A-Za-z]:\//.test(raw) ? raw.slice(0, 2) : ''
  const rest = drive ? raw.slice(2) : raw
  if (!rest.startsWith('/')) return ''
  const out = []
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!out.length) return ''
      out.pop()
    } else out.push(part)
  }
  return `${drive}/${out.join('/')}`
}

function safeDecode(s) { try { return decodeURIComponent(s) } catch { return s } }

/**
 * Where an image of a document really is.
 * - `http(s)://…`, `data:…` → kind remote, src unchanged.
 * - `/abs/…` (or `C:/…`) → kind absolute, src unchanged.
 * - `file://…` → kind absolute, the path without the prefix.
 * - `./x.png`, `../a/x.png`, `x.png` → kind relative, `baseDir` joined and normalized; when the result leaves
 *   `baseDir` (`../../etc/passwd`) → kind outside, src unchanged; with no baseDir → kind unresolved, src unchanged.
 * Query and hash are dropped from local paths; percent escapes are decoded (marked writes spaces as %20).
 * Other schemes (`javascript:`, `blob:` …) → kind other, src unchanged (DOMPurify has already judged them).
 */
export function resolveMarkdownImageSrc(src, baseDir = '') {
  const value = String(src ?? '').trim()
  if (!value) return { kind: 'empty', src: value }
  if (/^(?:https?:)?\/\//i.test(value) || /^data:/i.test(value)) return { kind: 'remote', src: value }
  if (/^file:\/\//i.test(value)) {
    const p = safeDecode(value.replace(/^file:\/\/(?:localhost)?/i, '').split(/[?#]/)[0]).replace(/^\/([A-Za-z]:\/)/, '$1')
    return { kind: 'absolute', src: p }
  }
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) return { kind: 'absolute', src: value }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('#')) return { kind: 'other', src: value }
  const base = normalizePosixPath(baseDir)
  if (!base) return { kind: 'unresolved', src: value }
  const rel = safeDecode(value.split(/[?#]/)[0])
  const joined = normalizePosixPath(`${base}/${rel}`)
  const inside = joined && (joined === base || joined.startsWith(base.endsWith('/') ? base : `${base}/`))
  return inside ? { kind: 'relative', src: joined } : { kind: 'outside', src: value }
}

function escapeAttr(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
function unescapeAttr(s) {
  return String(s).replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]))
}

/**
 * Rewrites the <img> tags of sanitized HTML (DOMPurify output: double-quoted attributes) once, before it is shown:
 * a relative or file:// src becomes `data-local-src="<absolute path>"` without `src` (enhanceLocalMedia loads it
 * through read-local-file, and the preview / lightbox read the same `data-local-path`); a src that leaves the base
 * directory or cannot be resolved becomes a failure placeholder naming the original path. Remote, absolute and
 * already-local images are left as they are. Returns { html, images: [{ from, kind, src }] }.
 */
export function rewriteDocImages(html, baseDir = '') {
  const images = []
  const out = String(html || '').replace(/<img\b([^>]*)>/gi, (tag, attrs) => {
    if (/\sdata-local-src="/i.test(` ${attrs}`)) return tag
    const m = /(^|\s)src="([^"]*)"/i.exec(attrs)
    if (!m) return tag
    const from = unescapeAttr(m[2])
    const r = resolveMarkdownImageSrc(from, baseDir)
    images.push({ from, kind: r.kind, src: r.src })
    if (r.kind === 'relative' || (r.kind === 'absolute' && /^file:/i.test(from))) {
      const rest = `${attrs.slice(0, m.index)} ${attrs.slice(m.index + m[0].length)}`.trim()
      return `<img data-local-src="${escapeAttr(r.src)}"${rest ? ` ${rest}` : ''}>`
    }
    if (r.kind === 'outside' || r.kind === 'unresolved') {
      const why = r.kind === 'outside' ? '路径越出文档目录' : '没有文档目录，无法解析相对路径'
      return `<span class="ot-local-img-error" data-testid="doc-image-unresolved" title="${escapeAttr(from)}">图片无法显示：${escapeAttr(from)}（${why}）</span>`
    }
    return tag
  })
  return { html: out, images }
}
