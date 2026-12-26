import { useState, type FormEvent } from 'react'

import { SelectField } from '../controls/SelectField'
import { Textarea } from '../controls/Textarea'
import { Button } from '../markdown/Button'
import { TextField as Input } from '../controls/TextField'
import type { CollaborationTranslate } from '../i18n'
import type { ExternalAgentRegistration, ExternalAgentRegistrationResult } from './externalAgentApi'

const templates = {
  'application/json': [
    '{',
    '  "input": {{input}},',
    '  "callbackUrl": {{callbackUrl}},',
    '  "callbackToken": {{callbackToken}},',
    '  "invocationId": {{invocationId}},',
    '  "deliveryId": {{deliveryId}}',
    '}',
  ].join('\n'),
  'application/xml': [
    '<task>',
    '  <input>{{input}}</input>',
    '  <callbackUrl>{{callbackUrl}}</callbackUrl>',
    '  <callbackToken>{{callbackToken}}</callbackToken>',
    '  <invocationId>{{invocationId}}</invocationId>',
    '  <deliveryId>{{deliveryId}}</deliveryId>',
    '</task>',
  ].join('\n'),
  'application/x-www-form-urlencoded':
    'input={{input}}&callbackUrl={{callbackUrl}}&callbackToken={{callbackToken}}&invocationId={{invocationId}}&deliveryId={{deliveryId}}',
  'text/plain':
    '{{input}}\n\nCallback: {{callbackUrl}}\nToken: {{callbackToken}}\nInvocation: {{invocationId}}\nDelivery: {{deliveryId}}',
}

type ContentType = keyof typeof templates

type Props = {
  translate: CollaborationTranslate
  create(input: ExternalAgentRegistration): Promise<ExternalAgentRegistrationResult>
  checkConnection(agentId: string): Promise<{ connected: boolean }>
  onBack(): void
  onCreated(keepOpen?: boolean): Promise<void>
}

export function ExternalProjectAgentForm({
  translate: t,
  create,
  checkConnection,
  onBack,
  onCreated,
}: Props) {
  const [name, setName] = useState('')
  const [type, setType] = useState<ExternalAgentRegistration['type']>('hook')
  const [cardUrl, setCardUrl] = useState('')
  const [token, setToken] = useState('')
  const [url, setUrl] = useState('')
  const [method, setMethod] = useState('POST')
  const [contentType, setContentType] = useState<ContentType>('application/json')
  const [template, setTemplate] = useState(templates[contentType])
  const [authorization, setAuthorization] = useState('')
  const [saved, setSaved] = useState<ExternalAgentRegistrationResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [checking, setChecking] = useState(false)
  const [connected, setConnected] = useState(false)

  async function checkWorker() {
    if (!saved || checking) return
    setChecking(true)
    setError('')
    try {
      setConnected((await checkConnection(saved.id)).connected)
    } catch {
      setError(t('externalAgent.connectionCheckFailed'))
    } finally {
      setChecking(false)
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result =
        saved ??
        (await create(
          type === 'a2a'
            ? {
                name: name.trim(),
                type,
                a2a: {
                  cardUrl: cardUrl.trim(),
                  bearerToken: token.trim() || undefined,
                },
              }
            : type === 'worker'
              ? { name: name.trim(), type }
              : {
                  name: name.trim(),
                  type,
                  hook: {
                    url: url.trim(),
                    method,
                    contentType,
                    template,
                    headers: authorization ? { Authorization: authorization } : {},
                  },
                }
        ))
      setToken('')
      setSaved(result)
      await onCreated(Boolean(result.workerToken && !saved))
    } catch (cause) {
      setError(
        type === 'a2a'
          ? t('externalAgent.a2aError')
          : cause instanceof Error
            ? cause.message
            : t('externalAgent.saveFailed')
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="flex min-h-0 flex-col" onSubmit={submit} data-testid="external-agent-form">
      <div className="grid min-h-0 gap-4 overflow-auto px-5 py-4">
        {saved?.workerToken ? (
          <>
            <p
              role="status"
              className="text-sm text-text-primary"
              data-testid="external-agent-worker-status"
            >
              {t(connected ? 'externalAgent.workerConnected' : 'externalAgent.workerCreated')}
            </p>
            <p className="text-sm text-text-secondary">{t('externalAgent.workerTokenHint')}</p>
            <label className="grid gap-1 text-sm">
              {t('externalAgent.workerEndpoint')}
              <Input
                value={saved.workerEndpoint}
                readOnly
                data-testid="external-agent-worker-endpoint"
              />
            </label>
            <label className="grid gap-1 text-sm">
              {t('externalAgent.workerToken')}
              <Input
                type="password"
                value={saved.workerToken}
                readOnly
                data-testid="external-agent-worker-token"
              />
            </label>
            <Button
              type="button"
              variant={copied ? 'secondary' : 'primary'}
              className="justify-self-start"
              data-testid="external-agent-copy-token"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(saved.workerToken!)
                  setCopied(true)
                } catch {
                  setError(t('externalAgent.copyFailed'))
                }
              }}
            >
              {t(copied ? 'externalAgent.copied' : 'externalAgent.copyToken')}
            </Button>
            <p className="text-sm text-text-secondary">{t('externalAgent.workerStartHint')}</p>
            <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 text-code">
              <code>
                {[
                  'createWorker({',
                  '  endpoint: process.env.WEWORK_ENDPOINT,',
                  '  token: process.env.WEWORK_WORKER_TOKEN,',
                  '})',
                ].join('\n')}
              </code>
            </pre>
            <a
              className="justify-self-start text-sm text-text-primary underline underline-offset-4"
              data-testid="external-agent-worker-guide"
              href={`https://github.com/wecode-ai/Wegent/blob/main/docs/${t.locale === 'zh-CN' ? 'zh' : 'en'}/wework/external-agent-protocol.md`}
              target="_blank"
              rel="noreferrer"
            >
              {t('externalAgent.workerGuide')}
            </a>
            <Button
              type="button"
              variant="secondary"
              className="justify-self-start"
              disabled={checking}
              onClick={checkWorker}
              data-testid="external-agent-check-connection"
            >
              {t(checking ? 'externalAgent.checking' : 'externalAgent.checkConnection')}
            </Button>
          </>
        ) : (
          <>
            <label className="grid gap-1 text-sm">
              {t('externalAgent.name')}
              <Input
                required
                maxLength={100}
                value={name}
                onChange={event => setName(event.target.value)}
                data-testid="external-agent-name"
              />
            </label>
            <label className="grid gap-1 text-sm">
              {t('externalAgent.transport')}
              <SelectField<ExternalAgentRegistration['type']>
                value={type}
                options={[
                  { value: 'hook', label: t('externalAgent.hook') },
                  { value: 'worker', label: t('externalAgent.worker') },
                  { value: 'a2a', label: t('externalAgent.a2a') },
                ]}
                onChange={setType}
                testId="external-agent-transport"
                accessibleLabel={t('externalAgent.transport')}
              />
            </label>
            {type === 'a2a' ? (
              <>
                <label className="grid gap-1 text-sm">
                  {t('externalAgent.cardUrl')}
                  <Input
                    type="url"
                    value={cardUrl}
                    required
                    placeholder="https://agent.example.com/.well-known/agent-card.json"
                    data-testid="external-agent-card-url"
                    onChange={e => setCardUrl(e.target.value)}
                  />
                  <span className="text-text-secondary">{t('externalAgent.a2aHint')}</span>
                </label>
                <label className="grid gap-1 text-sm">
                  {t('externalAgent.bearerToken')}
                  <Input
                    type="password"
                    maxLength={4096}
                    autoComplete="off"
                    value={token}
                    data-testid="external-agent-bearer"
                    onChange={e => setToken(e.target.value)}
                  />
                </label>
              </>
            ) : type === 'hook' ? (
              <>
                <label className="grid gap-1 text-sm">
                  {t('externalAgent.hookUrl')}
                  <Input
                    required
                    type="url"
                    placeholder="https://hooks.example.com/tasks"
                    value={url}
                    onChange={event => setUrl(event.target.value)}
                    data-testid="external-agent-hook-url"
                  />
                </label>
                <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-3">
                  <label className="grid gap-1 text-sm">
                    {t('externalAgent.method')}
                    <SelectField
                      value={method}
                      options={['POST', 'PUT', 'PATCH'].map(value => ({
                        value,
                        label: value,
                      }))}
                      onChange={setMethod}
                      testId="external-agent-hook-method"
                      accessibleLabel={t('externalAgent.method')}
                    />
                  </label>
                  <label className="grid gap-1 text-sm">
                    {t('externalAgent.format')}
                    <SelectField<ContentType>
                      value={contentType}
                      options={[
                        { value: 'application/json', label: 'JSON' },
                        { value: 'application/xml', label: 'XML' },
                        {
                          value: 'application/x-www-form-urlencoded',
                          label: t('externalAgent.form'),
                        },
                        { value: 'text/plain', label: t('externalAgent.text') },
                      ]}
                      onChange={next => {
                        if (template === templates[contentType]) setTemplate(templates[next])
                        setContentType(next)
                      }}
                      testId="external-agent-hook-format"
                      accessibleLabel={t('externalAgent.format')}
                    />
                  </label>
                </div>
                <label className="grid gap-1 text-sm">
                  {t('externalAgent.authorization')}
                  <Input
                    type="password"
                    autoComplete="off"
                    value={authorization}
                    onChange={event => setAuthorization(event.target.value)}
                    data-testid="external-agent-hook-authorization"
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  {t('externalAgent.template')}
                  <Textarea
                    required
                    rows={6}
                    className="font-mono text-code"
                    value={template}
                    onChange={event => setTemplate(event.target.value)}
                    data-testid="external-agent-hook-template"
                  />
                  <span className="text-text-secondary">{t('externalAgent.templateHint')}</span>
                </label>
              </>
            ) : (
              <p className="text-sm text-text-secondary">{t('externalAgent.workerHint')}</p>
            )}
          </>
        )}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      <footer className="flex justify-end gap-2 border-t border-border px-5 py-3">
        {!saved ? (
          <Button
            variant="ghost"
            type="button"
            disabled={busy}
            onClick={onBack}
            data-testid="external-agent-back"
          >
            {t('externalAgent.back')}
          </Button>
        ) : null}
        <Button
          type="submit"
          variant={saved?.workerToken && !copied ? 'secondary' : 'primary'}
          disabled={busy || !name.trim()}
          data-testid="external-agent-save"
        >
          {t(busy ? 'externalAgent.saving' : saved ? 'externalAgent.done' : 'externalAgent.save')}
        </Button>
      </footer>
    </form>
  )
}
