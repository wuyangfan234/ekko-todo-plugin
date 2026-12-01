import React from 'react'
import { ArrowsInSimple, ArrowsOutSimple } from '@phosphor-icons/react'

/** Title / aria text for the immersive switch, per controller status (see immersive-chrome.js). */
export function immersiveToggleTitle(enabled, status) {
  if (!enabled) return '隐藏宿主标题栏（沉浸模式）：已关闭，点击开启'
  if (status === 'forced') return '隐藏宿主标题栏（沉浸模式）：已开启，但地址带 chrome=1，标题栏保持显示'
  if (status === 'missing') return '隐藏宿主标题栏（沉浸模式）：未生效，宿主页面结构不匹配，未隐藏。点击关闭'
  return '隐藏宿主标题栏（沉浸模式）：已开启，点击恢复标题栏'
}

/** Icon button that switches immersive mode. `status` is 'on' | 'off' | 'missing' | 'forced'. */
export function ImmersiveToggle({ enabled, status, onToggle, size = 15, className = 'ot-icon-btn', testId = 'btn-immersive' }) {
  const unapplied = enabled && (status === 'missing' || status === 'forced')
  const title = immersiveToggleTitle(enabled, status)
  const Icon = enabled ? ArrowsInSimple : ArrowsOutSimple
  return (
    <button
      type="button"
      className={`${className} ot-immersive-btn${enabled ? ' is-on' : ''}${unapplied ? ' is-unapplied' : ''}`}
      onClick={onToggle}
      title={title}
      aria-label={title}
      aria-pressed={enabled}
      data-testid={testId}
      data-immersive-status={enabled ? status : 'off'}
    >
      <Icon size={size} weight="regular" />
    </button>
  )
}
