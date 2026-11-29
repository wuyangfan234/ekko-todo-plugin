// Todo #155: phone Agent page "让大总管帮我创建" must reveal the chief-create-agent box by
// switching to the detail view on phone (<= 780px), without kicking users back to list on close
// and without altering desktop (> 780px) behavior.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanupClient,
  hasClass,
  installPageEnvironment,
  loadClient,
  mountElement,
  window as miniWin,
} from './helpers/mini-dom.mjs'

let mod = null
async function getMod() {
  if (!mod) mod = await loadClient({ AgentManager: 'components/AgentManager.jsx' })
  return mod
}
after(() => cleanupClient())

function makeProps(overrides = {}) {
  const agents = [
    {
      id: 'agent-chief',
      name: '大总管',
      role: 'chief',
      roleLabel: '总管',
      engine: 'hermes',
      mode: 'scoped',
      model: 'gpt-5.4',
      provider: 'openai-codex',
      modelConfigs: [
        {
          id: 'cfg-1',
          label: '首选配置',
          engine: 'hermes',
          mode: 'scoped',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          reasoningEffort: 'high',
        },
      ],
      autoFallback: true,
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
      memoryEnabled: true,
      maxTurns: 300,
      systemPrompt: '',
      readOnly: false,
      cooldowns: [],
      updatedAt: 1,
    },
    {
      id: 'agent-builder',
      name: '全栈主程',
      role: 'builder',
      roleLabel: '开发执行',
      engine: 'codex',
      mode: 'global',
      model: 'gpt-5.4',
      provider: 'openai-codex',
      modelConfigs: [
        {
          id: 'cfg-2',
          label: '首选配置',
          engine: 'codex',
          mode: 'global',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          reasoningEffort: 'high',
        },
      ],
      autoFallback: true,
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
      memoryEnabled: true,
      maxTurns: 300,
      systemPrompt: '',
      readOnly: false,
      cooldowns: [],
      updatedAt: 1,
    },
  ]
  return {
    ctx: { ui: { notify() {} } },
    state: { agents, settings: { chiefAgentId: 'agent-chief' }, runtime: {} },
    liveEngines: [{ id: 'hermes', name: 'Hermes Agent', installed: true, version: '宿主原生' }],
    installedEngineOptions: [{ id: 'hermes', name: 'Hermes Agent', installed: true, version: '宿主原生' }],
    busy: false,
    layout: 'page',
    onSaveAgent: async () => null,
    onDeleteAgent: async () => null,
    onClearCooldowns: async () => null,
    onFetchModelCatalog: async () => null,
    onAskChiefCreateAgent: () => {},
    ...overrides,
  }
}

async function withMountedAgentManager({ isPhone, props = {} }, fn) {
  const m = await getMod()
  const restoreEnv = installPageEnvironment({ width: isPhone ? 375 : 1440 })
  const prevMatchMedia = miniWin.matchMedia
  miniWin.matchMedia = query => ({
    matches: Boolean(isPhone && /max-width:\s*780px/.test(String(query))),
    media: String(query),
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
  const view = await mountElement(m, m.React.createElement(m.AgentManager, makeProps(props)))
  try {
    await fn(view)
  } finally {
    await view.unmount()
    miniWin.matchMedia = prevMatchMedia
    restoreEnv()
  }
}

test('#155-1: phone list view click switches to is-detail and reveals chief-create-agent box & input', async () => {
  await withMountedAgentManager({ isPhone: true }, async view => {
    const wrap = view.q('agent-manager')
    assert.ok(wrap, 'agent-manager wrapper rendered')
    assert.equal(hasClass(wrap, 'ot-am-wrap--page'), true)
    assert.equal(hasClass(wrap, 'is-list'), true, 'starts in is-list on phone')
    assert.equal(hasClass(wrap, 'is-detail'), false)

    await view.click(view.q('btn-chief-create-agent'))

    assert.equal(hasClass(wrap, 'is-detail'), true, 'switches to is-detail on phone click')
    assert.equal(hasClass(wrap, 'is-list'), false, 'leaves is-list so detail col is no longer display:none')
    assert.equal(hasClass(wrap, 'is-chief-assist'), true, 'marks wrapper as chief-assist focused')
    assert.ok(view.q('chief-create-agent-box'), 'chief-create-agent-box rendered')
    assert.ok(view.q('input-chief-create-agent'), 'input-chief-create-agent rendered')
  })
})

test('#155-2: phone second click closes chief-create-agent box without kicking user back to list', async () => {
  await withMountedAgentManager({ isPhone: true }, async view => {
    const wrap = view.q('agent-manager')
    await view.click(view.q('btn-chief-create-agent'))
    assert.equal(hasClass(wrap, 'is-detail'), true)
    assert.ok(view.q('chief-create-agent-box'))

    await view.click(view.q('btn-chief-create-agent'))
    assert.equal(view.q('chief-create-agent-box'), null, 'box closes on second click')
    assert.equal(hasClass(wrap, 'is-detail'), true, 'remains in is-detail rather than kicking back to list')
    assert.equal(hasClass(wrap, 'is-chief-assist'), false, 'focus modifier cleared when closed')
  })
})

test('#155-3: desktop (> 780px) keeps is-list unchanged while revealing chief-create-agent box', async () => {
  await withMountedAgentManager({ isPhone: false }, async view => {
    const wrap = view.q('agent-manager')
    assert.equal(hasClass(wrap, 'is-list'), true)

    await view.click(view.q('btn-chief-create-agent'))
    assert.equal(hasClass(wrap, 'is-list'), true, 'desktop does not flip mobileDetail to is-detail')
    assert.equal(hasClass(wrap, 'is-detail'), false)
    assert.ok(view.q('chief-create-agent-box'), 'box renders in always-visible right column on desktop')
    assert.ok(view.q('input-chief-create-agent'))
  })
})

test('#155-4: phone chief-create-agent input submits trimmed description to onAskChiefCreateAgent', async () => {
  const calls = []
  await withMountedAgentManager(
    { isPhone: true, props: { onAskChiefCreateAgent: desc => calls.push(desc) } },
    async view => {
      await view.click(view.q('btn-chief-create-agent'))
      const input = view.q('input-chief-create-agent')
      assert.ok(input)
      await view.input(input, '  小红书选题排版助手  ')
      await view.click(view.q('btn-submit-chief-create-agent'))
      assert.deepEqual(calls, ['小红书选题排版助手'])
      assert.equal(view.q('chief-create-agent-box'), null, 'box closes after submit')
    },
  )
})

test('#155-5: phone in is-list without clicking button must not render chief-create-agent-box', async () => {
  await withMountedAgentManager({ isPhone: true }, async view => {
    const wrap = view.q('agent-manager')
    assert.equal(hasClass(wrap, 'is-list'), true)
    assert.equal(view.q('chief-create-agent-box'), null, 'box is absent before user clicks')
    assert.equal(view.q('input-chief-create-agent'), null)
  })
})
