// #243: the team-level skills of a project, read from git (never from a working tree), and the skills a merge
// brings into the default branch. Read-only: nothing here writes to a repository. Only the frontmatter
// (`name` / `description`, within the first 4 KB of SKILL.md) and the directory names are read, never the body;
// see docs/CAPABILITY-PROMOTION.md.
import { execFile } from 'node:child_process'
import { buildAugmentedEnv } from './git-engine.mjs'

export const SKILLS_ROOT = '.agents/skills'
export const TEAM_SKILL_LIST_MAX = 200
export const SKILL_TIMELINE_NAMES_MAX = 20
const SKILL_HEAD_CHARS = 4096
const SKILL_DESCRIPTION_MAX = 300
const GIT_TIMEOUT_MS = 10000

const unsafeSkillDir = n => !n || n.includes('..') || /[\\/]/.test(n) || n.startsWith('.') || /[\u0000-\u001f]/.test(n)

function git(repoPath, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: repoPath, env: buildAugmentedEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout))
    })
  })
}

/** The full sha of `refs/heads/<branch>`, '' when it cannot be read. */
export async function readBranchTip(repoPath, branch) {
  if (!repoPath || !branch) return ''
  try { return (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])).trim() } catch { return '' }
}

/** Skill directory names under `.agents/skills/` named by a list of repository paths (sorted, unique, safe). */
export function skillDirsOfPaths(paths = []) {
  const dirs = new Set()
  for (const raw of paths) {
    const p = String(raw || '').trim()
    if (!p.startsWith(`${SKILLS_ROOT}/`)) continue
    const dir = p.slice(SKILLS_ROOT.length + 1).split('/')[0]
    // A file straight in .agents/skills/ (no directory) is not a skill.
    if (!dir || dir === p.slice(SKILLS_ROOT.length + 1) || unsafeSkillDir(dir)) continue
    dirs.add(dir)
  }
  return [...dirs].sort()
}

/**
 * The skill directories that a move of the branch from `fromSha` to `toSha` added or modified (deleted files do
 * not count: a removed skill is not "brought in"). [] when either sha is missing, they are equal, or git fails.
 */
export async function skillsChangedBetween(repoPath, fromSha, toSha) {
  if (!repoPath || !fromSha || !toSha || fromSha === toSha) return []
  try {
    const out = await git(repoPath, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', fromSha, toSha, '--', `${SKILLS_ROOT}/`])
    return skillDirsOfPaths(out.split('\n'))
  } catch {
    return []
  }
}

/** The timeline line of a merge that brought skills in; '' when it brought none. Names only, never contents. */
export function skillsMergedTimelineText(baseBranch, dirs = []) {
  if (!dirs.length) return ''
  const shown = dirs.slice(0, SKILL_TIMELINE_NAMES_MAX)
  const more = dirs.length > shown.length ? ` 等（另 ${dirs.length - shown.length} 个未列出）` : ''
  return `本卡带入 ${dirs.length} 个技能进 ${baseBranch}：${shown.join('、')}${more}`
}

export function parseSkillFrontmatter(head) {
  const m = String(head || '').replace(/^\uFEFF/, '').slice(0, SKILL_HEAD_CHARS).match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const fields = {}
  for (const line of (m ? m[1] : '').split(/\r?\n/)) {
    const kv = line.match(/^(name|description)\s*:\s*(.*)$/)
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return fields
}

/**
 * The traceable source of a team skill: the commit that first added `<dir>/SKILL.md` on `branch`, and the card
 * number (`#N`) in a subject. Two walks: the first-parent one finds the commit on the branch line that brought the
 * file in (the merge commit `feat(ekko-todo): #N …` the plugin writes, or the card's own commit on a fast-forward);
 * when its subject names no card, the commit that created the file on any line is asked too. sourceCommit is the
 * branch-line commit. { commit: '', card: null } when not found.
 */
async function skillOrigin(repoPath, branch, dir) {
  const path = `${SKILLS_ROOT}/${dir}/SKILL.md`
  const earliest = async extra => {
    try {
      const out = await git(repoPath, ['log', ...extra, branch, '--diff-filter=A', '--format=%H%x09%s', '--', path])
      const lines = out.split('\n').filter(Boolean)
      const [sha = '', ...rest] = (lines[lines.length - 1] || '').split('\t')
      const num = rest.join('\t').match(/#(\d+)/)
      return { sha, card: num ? Number(num[1]) : null }
    } catch {
      return { sha: '', card: null }
    }
  }
  const line = await earliest(['--first-parent'])
  const card = line.card ?? (await earliest([])).card
  return { commit: line.sha ? line.sha.slice(0, 12) : '', card: card ?? null }
}

/**
 * The team-level skills of a project: every `.agents/skills/<dir>/SKILL.md` on `refs/heads/<branch>` (the default
 * branch), sorted by directory, at most TEAM_SKILL_LIST_MAX. Each: { dir, name, description, sourceCard,
 * sourceCommit }. sourceCard is the card number in the subject of the commit that added it (null when the subject
 * names none). Returns { skills, error } — error is '' or a short reason (no repository, no branch).
 */
export async function listTeamSkills(repoPath, branch) {
  if (!repoPath || !branch) return { skills: [], error: 'no repository or branch' }
  const tip = await readBranchTip(repoPath, branch)
  if (!tip) return { skills: [], error: `branch ${branch} not found` }
  let listing = ''
  try {
    listing = await git(repoPath, ['ls-tree', '--name-only', `${tip}:${SKILLS_ROOT}`])
  } catch {
    return { skills: [], error: '' } // no .agents/skills on the branch: zero team skills
  }
  const dirs = listing.split('\n').map(s => s.trim()).filter(d => d && !unsafeSkillDir(d)).sort().slice(0, TEAM_SKILL_LIST_MAX)
  const skills = []
  for (const dir of dirs) {
    let head = ''
    try {
      const type = (await git(repoPath, ['cat-file', '-t', `${tip}:${SKILLS_ROOT}/${dir}/SKILL.md`])).trim()
      if (type !== 'blob') continue
      head = (await git(repoPath, ['cat-file', 'blob', `${tip}:${SKILLS_ROOT}/${dir}/SKILL.md`])).slice(0, SKILL_HEAD_CHARS)
    } catch { continue }
    const fields = parseSkillFrontmatter(head)
    const origin = await skillOrigin(repoPath, tip, dir)
    skills.push({
      dir,
      name: fields.name && !unsafeSkillDir(fields.name) ? fields.name : dir,
      description: String(fields.description || '').slice(0, SKILL_DESCRIPTION_MAX),
      sourceCard: origin.card,
      sourceCommit: origin.commit,
    })
  }
  return { skills, error: '' }
}
