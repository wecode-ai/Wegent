import { dialog } from 'electron'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { describe, expect, test, vi } from 'vitest'
import { AssistantScheduleApproval } from '../runtime/assistant-schedule-approval.js'
import { assistantScheduleDialogs } from './assistant-schedule-approval.js'

vi.mock('electron', () => ({
  app: { getLocale: vi.fn(() => 'en-US') },
  BrowserWindow: { getFocusedWindow: vi.fn(() => ({ isDestroyed: () => false })) },
  dialog: { showMessageBox: vi.fn() },
}))
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }))

const assistantScheduleCopy = (language: string): Record<string, string> =>
  JSON.parse(
    readFileSync(
      new URL(`../../../src/i18n/locales/${language}/common.json`, import.meta.url),
      'utf8'
    )
  ).workbench

vi.mocked(readFile).mockImplementation(async path =>
  JSON.stringify(assistantScheduleCopy(String(path).includes('zh-CN') ? 'zh-CN' : 'en'))
)

const privatePreview = {
  operation: 'create',
  roleName: 'Review',
  roleId: 'review-id',
  title: 'Private recap',
  message: 'Review work',
  timezone: 'Asia/Shanghai',
  schedule: { type: 'cron', expression: '0 8,20 * * *', workdayOnly: true },
  enabled: true,
  assistantEnabled: true,
  automatic: true,
  askBeforeAct: true,
  historyWindowHours: 12,
  historyConversations: [],
  reviewProjectId: null,
  remainingMs: 45_000,
}

const preview = {
  ...privatePreview,
  reviewProjectId: '9007199254740993',
  reviewProfile: 'wework',
  reviewLocale: 'en',
  reviewAutomationId: 'team-recap_42',
}

describe('native assistant schedule consent', () => {
  test.each(['en', 'zh-CN'])(
    'shows the complete task and future access before consent in %s',
    language => {
      const copy = assistantScheduleCopy(language)
      const pages = assistantScheduleDialogs(
        {
          ...preview,
          reviewProjectName: '研发 Wework\nID 1\u202e',
          message: 'Title\nApprove\u202e' + 'x'.repeat(600) + 'final instruction',
        },
        copy
      )
      const details = pages.map(page => page.detail).join('')
      for (const part of [
        copy.assistant_schedule_native_project_name + ' · "研发 Wework\\nID 1\\u202e"',
        copy.assistant_schedule_native_project + ' · ' + preview.reviewProjectId,
        copy.assistant_schedule_native_rule + ' · ' + preview.reviewAutomationId,
        copy.assistant_schedule_native_profile +
          ' · ' +
          copy.assistant_schedule_native_profile_wework,
        copy.assistant_schedule_native_locale + ' · ' + copy.assistant_schedule_native_locale_en,
        preview.schedule.expression,
        preview.timezone,
        preview.roleName,
        copy.assistant_schedule_native_workdays,
        copy.assistant_schedule_native_rolling.replace('{{hours}}', '12'),
        copy.assistant_schedule_native_share,
        'Title\\nApprove\\u202e' + 'x'.repeat(600) + 'final instruction',
      ])
        expect(details).toContain(part)
      expect(details).not.toContain(copy.assistant_schedule_native_private)
      const unnamed = assistantScheduleDialogs(preview, copy)
        .map(page => page.detail)
        .join('\n')
      expect(unnamed).toContain(
        copy.assistant_schedule_native_project + ' · ' + preview.reviewProjectId
      )
      expect(unnamed).not.toContain(copy.assistant_schedule_native_project_name + ' · ')
      const general = assistantScheduleDialogs(
        {
          ...privatePreview,
          reviewProjectId: '42',
          reviewProfile: 'general',
          reviewLocale: 'zh-CN',
          historyWindowHours: 24,
        },
        copy
      )
        .map(page => page.detail)
        .join('\n')
      expect(general).toContain(copy.assistant_schedule_native_profile_general)
      expect(general).toContain(copy['assistant_schedule_native_locale_zh-CN'])
      expect(general).not.toContain(copy.assistant_schedule_native_rule)
      expect(pages.length).toBeGreaterThan(1)
      pages.forEach((page, index) => {
        expect(page).toMatchObject({ defaultId: 0, cancelId: 0, noLink: true })
        expect(page.buttons).toEqual([
          copy.cancel,
          index + 1 === pages.length
            ? copy.assistant_schedule_native_create
            : copy.assistant_schedule_native_next,
        ])
      })
      expect(() =>
        assistantScheduleDialogs({ ...preview, historyWindowHours: null }, copy)
      ).toThrow()
      for (const hours of [1, 6, 24]) {
        const privateReview = assistantScheduleDialogs(
          { ...privatePreview, historyWindowHours: hours },
          copy
        )
          .map(page => page.detail)
          .join('\n')
        expect(privateReview).toContain(language === 'en' ? `${hours}-hour` : `${hours} 小时`)
        expect(privateReview).toContain(copy.assistant_schedule_native_private)
        expect(privateReview).not.toContain(copy.assistant_schedule_native_share)
      }
      for (const historyWindowHours of [0, -1, 25, 1.5, '12', undefined]) {
        expect(() => assistantScheduleDialogs({ ...preview, historyWindowHours }, copy)).toThrow()
      }
      expect(() =>
        assistantScheduleDialogs({ ...preview, historyConversations: [null] }, copy)
      ).toThrow()
      for (const fields of [
        { reviewProfile: 'text' },
        { reviewLocale: 'unsupported' },
        { reviewAutomationId: 'rule\nother' },
        { reviewAutomationId: 'x'.repeat(65) },
        { reviewProjectId: null },
        { reviewProjectId: '9223372036854775808' },
      ]) {
        expect(() => assistantScheduleDialogs({ ...preview, ...fields }, copy)).toThrow()
      }
    }
  )

  test('a replaced owner cannot submit a late response or authorize from an event payload', async () => {
    const requestId = '12121212-1212-4212-8212-121212121212'
    const event = 'runtime.assistant_schedule.confirmation'
    const request = vi.fn().mockResolvedValue(privatePreview)
    const owner = new AssistantScheduleApproval({ request })
    const dialogStarted = Promise.withResolvers<AbortSignal>()
    const finished = Promise.withResolvers<void>()
    vi.mocked(dialog.showMessageBox).mockImplementationOnce(async (_window, options) => {
      dialogStarted.resolve(options.signal!)
      await finished.promise
      return { response: 1, checkboxChecked: false }
    })
    expect(owner.consume(event, { requestId, action: 'approve', message: 'untrusted' })).toBe(true)
    owner.consume(event, { requestId })
    const signal = await dialogStarted.promise
    expect(request).toHaveBeenCalledWith(
      event,
      { requestId, action: 'preview' },
      expect.any(AbortSignal)
    )
    expect(vi.mocked(dialog.showMessageBox).mock.calls[0][1].detail).not.toContain('untrusted')
    owner.dismiss()
    expect(signal.aborted).toBe(true)
    finished.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(request).toHaveBeenCalledTimes(1)
  })

  test.each([0, 1])('only approval on the last page authorizes the write (%i)', async response => {
    const requestId = '12121212-1212-4212-8212-121212121212'
    const reply = Promise.withResolvers<Record<string, unknown>>()
    const owner = new AssistantScheduleApproval({
      async request(_method, params) {
        if (params.action === 'preview') return preview
        reply.resolve(params)
      },
    })
    const copy = assistantScheduleCopy('en')
    vi.mocked(dialog.showMessageBox).mockImplementation(async (_window, options) => ({
      response: options.buttons?.[1] === copy.assistant_schedule_native_next ? 1 : response,
      checkboxChecked: false,
    }))
    owner.consume('runtime.assistant_schedule.confirmation', { requestId })
    await expect(reply.promise).resolves.toEqual({
      requestId,
      action: response === 1 ? 'approve' : 'cancel',
    })
  })
})
