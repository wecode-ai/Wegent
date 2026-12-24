import { test, expect, TestData } from '../fixtures/test-fixtures'
import type { Page } from '@playwright/test'

const MODEL_RESOURCES_URL = '/resource-library?tab=mine&type=model&scope=personal'
const API_BASE_URL = process.env.E2E_API_URL || 'http://localhost:8000'

async function expectModelResourcePage(page: Page) {
  await expect(page).toHaveURL(/\/resource-library/)
  await expect(page.locator('[data-testid="my-resources"]')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('[data-testid="resource-type-model-filter"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(page.locator('[data-testid="resource-library-content"]')).toBeVisible({
    timeout: 15000,
  })
}

async function openCreateModelDialog(page: Page) {
  await page.locator('[data-testid="new-capability-button"]').click()
  await expect(page.locator('[data-testid="new-capability-menu"]')).toBeVisible({
    timeout: 10000,
  })
  await page.locator('[data-testid="new-capability-advanced"]').click()
  await expect(page.locator('[data-testid="new-capability-advanced-content"]')).toBeVisible()
  await page.locator('[data-testid="new-capability-type-model"]').click()

  const dialog = page.locator('[role="dialog"]')
  await expect(dialog).toBeVisible({ timeout: 10000 })
  await expect(dialog.locator('[data-testid="model-id-name-input"]')).toBeVisible({
    timeout: 10000,
  })
  return dialog
}

test.describe('Settings - Model Management', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(MODEL_RESOURCES_URL)
    await page.waitForLoadState('domcontentloaded')
    await expectModelResourcePage(page)
  })

  test('should configure an LLM with an image understanding sidecar', async ({
    page,
    request,
    testPrefix,
  }) => {
    const visionModelName = TestData.uniqueName(`${testPrefix}-vision`)
    const primaryModelName = TestData.uniqueName(`${testPrefix}-primary`)
    const token = await page.evaluate(() => localStorage.getItem('auth_token'))
    expect(token).toBeTruthy()
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }
    const createResponse = await request.post(`${API_BASE_URL}/api/v1/namespaces/default/models`, {
      headers,
      data: {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Model',
        metadata: {
          name: visionModelName,
          namespace: 'default',
          displayName: 'E2E Vision Sidecar',
        },
        spec: {
          modelConfig: {
            env: {
              model: 'claude',
              model_id: 'vision-model',
              api_key: 'test-api-key-for-e2e',
              base_url: 'https://vision.example',
            },
          },
          // Deliberately no spec.protocol: most Model CRDs only declare env.model, so
          // the sidecar picker has to derive the protocol from the bare runtime family.
          modelType: 'llm',
          isWeworkAvailable: true,
          modelCapabilities: {
            supportsImage: true,
          },
        },
      },
    })
    expect([200, 201]).toContain(createResponse.status())

    try {
      const dialog = await openCreateModelDialog(page)
      await dialog.locator('[data-testid="model-wework-available-switch"]').click()

      const sidecarSelect = dialog.locator('[data-testid="vision-sidecar-model-select"]')
      await expect(sidecarSelect).toBeVisible()
      await sidecarSelect.click()
      await page.getByRole('option', { name: 'E2E Vision Sidecar' }).click()

      await dialog.locator('[data-testid="model-id-name-input"]').fill(primaryModelName)
      await dialog.locator('[data-testid="model-id-select"]').click()
      await page.getByText('gpt-4o (Recommended)', { exact: true }).click()
      await dialog.locator('input#api_key').fill('test-api-key-for-e2e')
      await dialog.getByRole('button', { name: /Save|保存/ }).click()
      // Saving also persists the publication scope before closing the dialog.
      await expect(dialog).toBeHidden({ timeout: 10000 })

      await expect
        .poll(async () => {
          const response = await request.get(
            `${API_BASE_URL}/api/v1/namespaces/default/models/${primaryModelName}`,
            { headers }
          )
          if (!response.ok()) return null
          const createdModel = await response.json()
          return createdModel.spec?.modelConfig?.visionSidecarModel
        })
        .toEqual({
          modelName: visionModelName,
          modelType: 'user',
          namespace: 'default',
          resourceUserId: expect.any(Number),
          apiFormat: 'anthropic-messages',
        })
    } finally {
      for (const modelName of [primaryModelName, visionModelName]) {
        const deleteResponse = await request.delete(
          `${API_BASE_URL}/api/v1/namespaces/default/models/${modelName}`,
          { headers }
        )
        expect([200, 204, 404]).toContain(deleteResponse.status())
      }
    }
  })

  test('should save, reopen, and re-enable sending embedding dimensions', async ({
    page,
    request,
    testPrefix,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const modelName = TestData.uniqueName(`${testPrefix}-embedding`)
    const modelUrl = `${API_BASE_URL}/api/v1/namespaces/default/models/${modelName}`
    const token = await page.evaluate(() => localStorage.getItem('auth_token'))
    expect(token).toBeTruthy()
    const headers = { Authorization: `Bearer ${token}` }
    const dimensions = 32

    try {
      const dialog = await openCreateModelDialog(page)
      await dialog.getByTestId('model-id-name-input').fill(modelName)
      await dialog.getByTestId('model-category-select').click()
      await page.getByRole('option', { name: /^(Embedding|向量嵌入 \(Embedding\))$/ }).click()
      await dialog
        .getByPlaceholder(/Enter custom model ID|输入自定义模型 ID/)
        .fill('e2e-embedding-model')
      await dialog.locator('input#api_key').fill('test-api-key-for-e2e')
      await dialog.locator('input#embedding_dimensions').fill(String(dimensions))

      const checkbox = dialog.getByTestId('embedding-send-dimensions-checkbox')
      const label = dialog.locator('label[for="embedding_send_dimensions"]')
      const target = await label.boundingBox({ timeout: 5000 })
      expect(target?.width, 'mobile label hit area width').toBeGreaterThanOrEqual(44)
      expect(target?.height, 'mobile label hit area height').toBeGreaterThanOrEqual(44)
      await expect(checkbox).toBeChecked()
      await checkbox.click()
      await expect(checkbox).not.toBeChecked()

      const save = dialog.getByRole('button', { name: /^(Save|保存)$/ })
      await save.click()
      await expect(dialog, 'creating the opted-out embedding model').toBeHidden({ timeout: 10000 })
      const optedOut = await request.get(modelUrl, { headers, timeout: 10000 })
      await expect(optedOut).toBeOK()
      expect((await optedOut.json()).spec.embeddingConfig).toMatchObject({
        dimensions,
        send_dimensions: false,
      })

      await page.getByTestId(`edit-model-${modelName}-button`).click({ timeout: 10000 })
      await expect(checkbox, 'reopened embedding model checkbox').toBeVisible({ timeout: 10000 })
      await expect(checkbox).toHaveAttribute('aria-checked', 'false')
      await label.click()
      await expect(checkbox).toBeChecked()
      await save.click()
      await expect(dialog, 'saving the re-enabled embedding model').toBeHidden({ timeout: 10000 })
      const reEnabled = await request.get(modelUrl, { headers, timeout: 10000 })
      await expect(reEnabled).toBeOK()
      const config = (await reEnabled.json()).spec.embeddingConfig
      expect(config.dimensions).toBe(dimensions)
      expect(config).not.toHaveProperty('send_dimensions')
    } finally {
      const deleted = await request.delete(modelUrl, { headers, timeout: 10000 })
      expect([200, 204, 404]).toContain(deleted.status())
    }
  })

  test('should create new model', async ({ page, testPrefix }) => {
    const modelName = TestData.uniqueName(`${testPrefix}-model`)
    const dialog = await openCreateModelDialog(page)
    const nameInput = dialog.locator('[data-testid="model-id-name-input"]')
    await nameInput.fill(modelName)

    const apiKeyInput = dialog.locator('input#api_key, input[type="password"]').first()
    if (await apiKeyInput.isVisible({ timeout: 2000 }).catch(() => false)) {
      await apiKeyInput.fill('test-api-key-for-e2e')
    }

    const submitButton = dialog.locator('button:has-text("Save"), button:has-text("保存")').first()
    if (await submitButton.isVisible({ timeout: 3000 }).catch(() => false)) {
      await submitButton.click()
      await page.waitForTimeout(2000)
    }
  })
})
