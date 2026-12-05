// #215: base directory of a library document (documents.base_dir), against which its relative image paths are
// resolved by the reader (src/shared/doc-image-path.mjs).
import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'

const isFile = p => { try { return statSync(p).isFile() } catch { return false } }

// Repository-relative `.md` paths named in the text: `docs/design/x/REPORT.md`, also inside backticks or links, and
// absolute ones under the repository or the worktree. At most 20 are checked.
const MD_PATH_RE = /(?:[A-Za-z]:)?[\w./~\\-]*[\w-]\.md(?![\w])/g

function under(root, p) {
  if (!root) return ''
  const rel = relative(root, p)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : ''
}

/**
 * The directory recorded for a new document: the directory of the first `.md` file the text names that exists in
 * the worktree or the repository (written repository-relative onto `repoPath`, where the file is after the merge);
 * otherwise `repoPath`; '' when the card has no project path. `isFileImpl` is for tests.
 */
export function pickDocumentBaseDir({ text = '', repoPath = '', worktreePath = '' } = {}, isFileImpl = isFile) {
  if (!repoPath) return ''
  const seen = new Set()
  for (const m of String(text).matchAll(MD_PATH_RE)) {
    if (seen.size >= 20) break
    const cand = m[0].replace(/\\/g, '/').replace(/^\.\//, '')
    if (seen.has(cand)) continue
    seen.add(cand)
    let rel = ''
    if (isAbsolute(cand)) rel = under(worktreePath, cand) || under(repoPath, cand)
    else if (!cand.startsWith('..') && !cand.startsWith('~')) rel = cand
    if (!rel) continue
    if ((worktreePath && isFileImpl(join(worktreePath, rel))) || isFileImpl(join(repoPath, rel))) {
      const dir = dirname(rel)
      return dir === '.' ? repoPath : join(repoPath, dir)
    }
  }
  return repoPath
}

/**
 * The directory the reader uses now: the stored one, or — while the card is not merged yet and that directory
 * exists only in its worktree — the same directory inside the worktree.
 */
export function effectiveDocumentBaseDir({ baseDir = '', repoPath = '', worktreePath = '' } = {}, existsImpl = existsSync) {
  if (!baseDir || !repoPath || !worktreePath || baseDir === repoPath) return baseDir
  const rel = under(repoPath, baseDir)
  if (!rel || existsImpl(baseDir)) return baseDir
  const alt = join(worktreePath, rel)
  return existsImpl(alt) ? alt : baseDir
}
