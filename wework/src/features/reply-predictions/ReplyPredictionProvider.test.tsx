import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { AppPreferencesContext } from '@/features/app-preferences/appPreferencesContext'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { ReplyPredictionProvider } from './ReplyPredictionProvider'

test('a prediction module failing after typing preserves the active editor and its draft', async () => {
  const runtime = window.__WEWORK_DSH_UI__!
  const entries = [{ id: 'prediction', module: 'plugins/failing-prediction.js' }]
  window.__WEWORK_DSH_UI__ = {
    ...runtime,
    getEntries: name =>
      name === WEWORK_DSH_SLOTS.composerPrediction ? entries : runtime.getEntries(name),
  }
  const load = Promise.withResolvers<never>()
  window.__WEWORK_DSH_UI_MODULES__ = {
    ...window.__WEWORK_DSH_UI_MODULES__,
    [entries[0].module]: () => load.promise,
  }
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    render(
      <AppPreferencesContext.Provider
        value={{
          loaded: true,
          preferences: { ...defaultAppPreferences, replyPredictionsEnabled: true },
        }}
      >
        <ReplyPredictionProvider>
          <textarea aria-label="Draft" />
        </ReplyPredictionProvider>
      </AppPreferencesContext.Provider>
    )
    const editor = screen.getByRole('textbox')
    editor.focus()
    fireEvent.change(editor, { target: { value: 'unsent message' } })
    await act(async () => load.reject(new Error('prediction module unavailable')))
    expect(logged).toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toBe(editor)
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue('unsent message')
  } finally {
    logged.mockRestore()
    window.__WEWORK_DSH_UI__ = runtime
  }
})
