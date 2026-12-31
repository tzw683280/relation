import { useCallback, useEffect, useState } from 'react'

import { getMediaStats } from './api'
import type { AnalysisMaterialMode } from './MediaOptions'
import { buildImageContext, type ImageContextProgress } from './vision'
import {
  listVisionModelOptions,
  resolveVisionProvider,
  type VisionModelOption,
} from './vision-model'

/**
 * 把「分析素材」选择与视觉链路封装给工作台和联系人报告弹窗复用。
 * 默认纯文本：不加载图片、不调用视觉模型、不改变既有分析预算。
 */
export function useAnalysisMedia(input: { token: string; contactId: string | null }) {
  const [mode, setMode] = useState<AnalysisMaterialMode>('text')
  const [visionOptions, setVisionOptions] = useState<VisionModelOption[]>([])
  const [visionModelKey, setVisionModelKey] = useState('')
  const [imageCount, setImageCount] = useState<number | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [progress, setProgress] = useState<ImageContextProgress | null>(null)

  useEffect(() => {
    let cancelled = false
    void listVisionModelOptions()
      .then((options) => {
        if (cancelled) return
        setVisionOptions(options)
        setVisionModelKey((previous) => previous || options[0]?.key || '')
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void Promise.resolve()
      .then(async () => {
        if (cancelled) return
        setNotice(null)
        const stats =
          input.token && input.contactId ? await getMediaStats(input.token, input.contactId) : null
        if (!cancelled) setImageCount(stats?.images ?? null)
      })
      .catch(() => {
        if (!cancelled) setImageCount(null)
      })
    return () => {
      cancelled = true
    }
  }, [input.token, input.contactId])

  const resolveImageContext = useCallback(
    async (
      session: {
        id?: string
        contactId?: string | null
        contactInput?: { messageIds: readonly string[] }
      },
      signal?: AbortSignal,
    ): Promise<string | null> => {
      if (mode !== 'media') return null
      const contactId = session.contactId ?? input.contactId
      if (!input.token || !contactId) {
        setNotice('无法确定联系人，本次已按纯文本分析。')
        return null
      }
      const option = visionOptions.find((item) => item.key === visionModelKey) ?? null
      const provider = await resolveVisionProvider(option)
      if (!provider) {
        setNotice('没有找到可用的视觉模型，本次无法进行图片分析。')
        return null
      }
      setNotice(null)
      setProgress(null)
      try {
        const result = await buildImageContext({
          token: input.token,
          contactId,
          sessionId: session.id,
          messageIds: session.contactInput?.messageIds,
          provider,
          signal,
          onProgress: setProgress,
        })
        if (!result.context) {
          setNotice('该联系人没有可用的图片描述，本次已按纯文本分析。')
          return null
        }
        setNotice(
          `已分析 ${result.analyzed} 张图片，复用缓存 ${result.cached} 张${
            result.failed > 0 ? `，失败 ${result.failed} 张` : ''
          }。`,
        )
        return result.context
      } catch {
        setNotice('图片描述生成失败，本次已按纯文本分析。')
        return null
      } finally {
        setProgress(null)
      }
    },
    [mode, input.token, input.contactId, visionOptions, visionModelKey],
  )

  return {
    mode,
    setMode,
    visionOptions,
    visionModelKey,
    setVisionModelKey,
    imageCount,
    notice,
    progress,
    resolveImageContext,
  }
}
