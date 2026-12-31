import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  beginBrowserApproval,
  readEditorFixtureState,
  verifyBrowserFullControl,
} from '../modules/browser-full-control.mjs'
import { disconnectDesktopCloud } from '../modules/desktop-cloud-login.mjs'
import { createSetupRenderingEvidence } from '../modules/setup-rendering-evidence.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { verifyBrowserAnnotationWorkflow } from './browser-annotation-regression.mjs'
import { handlePasswordFixture, verifyBrowserPasswords } from './browser-passwords.mjs'
import { verifyBrowserChromeFocus } from './browser-chrome-focus.mjs'
import { verifyBrowserDocumentExports } from './browser-document-exports.mjs'
import {
  handleBrowserBoundaryHttp,
  verifyBrowserBoundariesAndBookmarks,
} from './browser-profile-boundaries.mjs'
import {
  handleBrowserHistoryModelRequest,
  verifyBrowserHistoryResume,
} from './browser-history-resume-regression.mjs'
import {
  handleBrowserDownloadHttp,
  verifyAgentDownloadPolicy,
  verifyBrowserDownloadHistory,
  verifyBrowserDownloadPolicy,
} from './browser-download-policy-regression.mjs'
import {
  verifyInterleavedVideoSettings,
  verifyRestoredVideoSettings,
  videoSettingsFixtureHtml,
} from './browser-video-settings-regression.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  CLOUD_ONLY,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  EMBEDDED_BROWSER_BRIDGE_COLLISION_COMPLETION_TEXT,
  EMBEDDED_BROWSER_BRIDGE_COLLISION_PROMPT,
  FRESH_CHAT_COMPLETION_TEXT,
  FRESH_CHAT_PROMPT,
  selectE2EModel,
} from '../modules/shared.mjs'
import { verifyEmbeddedBrowserClickCursor } from '../modules/embedded-browser-visibility.mjs'

// A task's sidebar switch and its workspace tab have different control IDs.
// Keep the actual workspace identity across tab projection and settings navigation.
const ACTIVE_TASK_TAB = '[data-tab-kind="task"][aria-selected="true"]'
const TASK_TAB_STRIP = '[data-testid="workspace-tab-strip"]'

async function restoreBrowserTask(control, taskTabId, timeoutMs, scope = '') {
  const tab = `${scope} [data-tab-kind="task"][data-tab-id="${taskTabId}"]`
  const options = { visible: true, timeoutMs }
  await control.command('clickWhenEnabled', tab, options)
  await control.command('waitFor', `${tab}[aria-selected="true"]`, options)
  await control.command(
    'waitFor',
    `[data-workspace-tab-content="${taskTabId}"][aria-hidden="false"]`,
    options
  )
}

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const BROWSER_INPUT_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-url-input"]`
const BROWSER_AGENT_STATUS_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-agent-status"]`
const BROWSER_AGENT_RESUME_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-agent-resume-button"]`
const BROWSER_AGENT_APPROVE_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-agent-approval-approve-button"]`
const BROWSER_AGENT_REJECT_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-agent-approval-reject-button"]`
const FLOATING_APPROVAL_SELECTOR = '[data-testid="browser-agent-approval-notice"]'
const FLOATING_APPROVE_SELECTOR = '[data-testid="browser-agent-approval-approve-button"]'
const BROWSER_AGENT_CURSOR_SELECTOR =
  '[data-testid="workspace-browser-agent-cursor"][data-visible="true"]'
const BROWSER_AGENT_TAB_ICON_SELECTOR =
  '[data-testid^="right-workspace-browser-tab-"][aria-selected="true"] [data-testid$="-agent-icon"]'
const TRANSIENT_NOTICE_SELECTOR = '[data-testid="transient-notice"]'
const WORKBENCH_BROWSER_LABEL_SELECTOR =
  '[data-testid="desktop-workbench-content"][data-embedded-browser-label]'
const BROWSER_LABEL = 'workspace-browser'
export const FIXTURE_PATH = '/embedded-browser-agent-fixture'
const VISIBILITY_FIXTURE_PATH = '/embedded-browser-visibility-fixture'
const ANNOTATION_FIXTURE_PATH = '/embedded-browser-annotation-fixture'
const REDIRECT_PATH = '/embedded-browser-agent-redirect'
const BRIDGE_RUNTIME_FILE = 'embedded-browser-bridge.json'
export const READY_TEXT = 'Embedded Browser Agent Fixture'
const FILLED_TEXT = 'filled: Alpha Beta'
const CLICKED_TEXT = 'clicked: Alpha Beta'
const DIRECT_FILLED_TEXT = 'filled: Gamma Delta'
const DIRECT_CLICKED_TEXT = 'clicked: Gamma Delta'
const DIRECT_DELETED_TEXT = 'deleted: Gamma Delta'
const EMBEDDED_BROWSER_SETUP_PROMPT =
  'WEWORK_DESKTOP_E2E_EMBEDDED_BROWSER_SETUP: create a local task before opening the browser.'
const EMBEDDED_BROWSER_SETUP_COMPLETION_TEXT = 'WEWORK_DESKTOP_E2E_EMBEDDED_BROWSER_SETUP_COMPLETE'
const HOVER_TEXT = 'hovered'
const SELECT_TEXT = 'selected: finance'
const CHECKED_TEXT = 'checked: true'
const SCROLLED_TEXT = 'scroll marker visible'
const LOCAL_FILE_TEXT = 'Local File Browser Fixture'
const LOCAL_MARKDOWN_TEXT = 'Local Markdown Browser Fixture'
const LOCAL_PLAINTEXT_TEXT = '中文无扩展名文本'
const LOCAL_TOAST_TEXT = '此文件无法预览'
const LOCAL_DIRECTORY_TEXT = 'local-directory-readme.txt'
const BROWSER_DATA_COOKIE_PATH = '/embedded-browser-data-cookie-fixture'
const BROWSER_DATA_CACHE_PATH = '/embedded-browser-data-cache-fixture'
const BROWSER_DATA_CACHE_RESOURCE_PATH = '/embedded-browser-data-cache-resource.js'
const BROWSER_MORE_BUTTON_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-more-button"]`
const BROWSER_CLEAR_DATA_SELECTOR = '[data-testid="workspace-browser-clear-data-item"]'
const BROWSER_CLEAR_COOKIES_SELECTOR = '[data-testid="workspace-browser-clear-cookies-item"]'
const BROWSER_CLEAR_CACHE_SELECTOR = '[data-testid="workspace-browser-clear-cache-item"]'
const BROWSER_NATIVE_VIEW_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-native-view"]`
const BROWSER_CLEAR_STARTED_TEXT = '开始清除浏览数据'
const BROWSER_CLEAR_COMPLETED_TEXT = '浏览数据已清除'
const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoDir = resolve(scriptDir, '..', '..', '..', '..')
let desktopScenarioExecutorBinary = null

async function readBrowserPanelLabel(control, scopeSelector, timeoutMs) {
  const selector = `${scopeSelector} ${WORKBENCH_BROWSER_LABEL_SELECTOR}`
  await control.command('waitFor', selector, { timeoutMs })
  return control.command('getAttribute', selector, { value: 'data-embedded-browser-label' })
}

export async function verifyTaskBrowserLabel(control, taskId, uiTimeoutMs) {
  const browserLabel = await readBrowserPanelLabel(control, ACTIVE_WORKBENCH_SELECTOR, uiTimeoutMs)
  assert.equal(
    browserLabel,
    `workspace-browser-${taskId.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
    'The fresh local task did not expose its task-scoped embedded browser label'
  )

  return browserLabel
}

export function fixtureHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${READY_TEXT}</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 16px; }
      h1 { margin: 0 0 12px; font-size: 24px; }
      label, input, button, output, select { display: block; margin-block: 6px; }
      input, button, select { font: inherit; padding: 4px 6px; }
      #scheme-deep-link { display: inline-block; margin-block: 6px; color: #0759d6; }
      #agent-confirm { display: inline; padding: 0; margin: 0 6px 0 0; }
      #agent-scroll-box { block-size: 120px; overflow: auto; border: 1px solid #ccc; padding: 8px; }
      #agent-scroll-spacer { block-size: 420px; }
    </style>
  </head>
  <body>
    <h1>${READY_TEXT}</h1>
    <a id="scheme-deep-link" href="wework://apps/todo">Open project workspace</a>
    <label for="agent-name">Agent name</label>
    <input id="agent-name" name="agent-name" placeholder="Name" />
    <button id="agent-submit" type="button">Run agent form</button>
    <button id="agent-delete" type="button">Delete agent record</button>
    <button id="agent-hover" type="button">Hover target</button>
    <textarea id="script-editor" aria-label="Code editor" oninput="this.dataset.edits = Number(this.dataset.edits || 0) + 1"></textarea>
    <textarea id="background-code-editor" aria-label="Background code editor" oninput="this.dataset.edits = Number(this.dataset.edits || 0) + 1"></textarea>
    <label for="agent-kind">Agent kind</label>
    <select id="agent-kind">
      <option value="general">General</option>
      <option value="finance">Finance</option>
    </select>
    <label><input id="agent-confirm" type="checkbox" aria-label="Confirm" /> Confirm</label>
    <div id="agent-scroll-box" role="region" aria-label="Scrollable results" tabindex="0">
      <div id="agent-scroll-spacer"></div>
      <div id="agent-scroll-marker">${SCROLLED_TEXT}</div>
    </div>
    <button id="agent-open-menu" type="button">Open language menu</button>
    <div id="agent-menu-slot"></div>
    <output id="agent-menu-status" role="status">menu-idle</output>
    <output id="agent-result" role="status">idle</output>
    <label id="review-selection-label" for="review-selection">Submit selection <a id="review-help" href="#review-help" onclick="event.preventDefault(); this.dataset.opened = 'true'">Help</a></label>
    <input id="review-selection" type="checkbox" />
    <select id="review-option" aria-label="Verification method" onchange="this.dataset.changes = Number(this.dataset.changes || 0) + 1">
      <option value="email">Email</option>
      <option value="app">Authenticator app</option>
    </select>
    <script>
      if (location.search === '?captions') {
        const video = document.createElement('video')
        video.hidden = true
        document.body.append(video)
        const captions = video.addTextTrack('captions', 'English', 'en')
        captions.mode = 'hidden'
        captions.addCue(new VTTCue(0.125, 1.75, 'Field <i>notes</i>'))
      }
      globalThis.$_ = 'page library value';
      const input = document.getElementById('agent-name');
      const result = document.getElementById('agent-result');
      const menuSlot = document.getElementById('agent-menu-slot');
      const menuStatus = document.getElementById('agent-menu-status');
      let escapeCount = 0;
      let findCount = 0;
      document.addEventListener('keydown', event => {
        if (event.isTrusted && event.key === 'Escape') escapeCount++;
        if (event.isTrusted && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') findCount++;
      });
      Object.defineProperty(globalThis, '__weworkE2eGuestFinds', {
        get: () => document.hasFocus() ? String(findCount) : 'unfocused'
      });
      Object.defineProperty(globalThis, '__weworkE2eGuestEscapes', {
        get: () => document.hasFocus() ? String(escapeCount) : 'unfocused'
      });
      Object.defineProperty(globalThis, '__weworkE2eEditorState', {
        get() {
          const editor = document.getElementById('script-editor');
          return JSON.stringify({ text: editor.value, edits: Number(editor.dataset.edits || 0) });
        }
      });
      Object.defineProperty(globalThis, '__weworkE2eReplaceBackgroundEditor', {
        set() {
          const editor = document.getElementById('background-code-editor');
          const replacement = editor.cloneNode(true);
          replacement.value = editor.value;
          editor.replaceWith(replacement);
        }
      });
      Object.defineProperty(globalThis, '__weworkE2eRefreshReviewSelection', {
        set() {
          const input = document.getElementById('review-selection');
          input.replaceWith(input.cloneNode(true));
        }
      });
      Object.defineProperty(globalThis, '__weworkE2eRefreshReviewOptions', {
        set() {
          const select = document.getElementById('review-option');
          const selected = select.value;
          select.prepend(select.lastElementChild);
          select.value = selected;
        }
      });
      Object.defineProperty(globalThis, '__weworkE2eAnimationProbe', {
        set() {
          const target = document.getElementById('agent-result');
          const started = performance.now();
          const animation = target.animate([{opacity:0},{opacity:1}], {duration:600,fill:'both'});
          animation.finished.then(() => {
            document.body.dataset.animationElapsed = String(performance.now() - started);
            document.body.dataset.animationFinished = 'true';
          });
        }
      });
      input.addEventListener('input', () => {
        result.textContent = 'filled: ' + input.value;
      });
      document.getElementById('agent-submit').addEventListener('click', () => {
        result.textContent = 'clicked: ' + input.value;
        document.body.dataset.clicked = 'true';
      });
      document.getElementById('agent-delete').addEventListener('click', () => {
        result.textContent = 'deleted: ' + input.value;
        document.body.dataset.deleted = 'true';
      });
      document.getElementById('agent-hover').addEventListener('mouseover', () => {
        result.textContent = '${HOVER_TEXT}';
      });
      document.getElementById('agent-kind').addEventListener('change', event => {
        result.textContent = 'selected: ' + event.target.value;
      });
      document.getElementById('agent-confirm').addEventListener('change', event => {
        result.textContent = 'checked: ' + event.target.checked;
      });
      document.getElementById('agent-open-menu').addEventListener('click', () => {
        menuSlot.innerHTML = '';
        setTimeout(() => {
          const hiddenItem = document.createElement('div');
          hiddenItem.setAttribute('role', 'menuitemcheckbox');
          hiddenItem.style.display = 'none';
          hiddenItem.textContent = 'English (Hidden)';
          const visibleItem = document.createElement('div');
          visibleItem.setAttribute('role', 'menuitemcheckbox');
          visibleItem.tabIndex = -1;
          visibleItem.textContent = 'English (US)';
          visibleItem.addEventListener('click', () => {
            setTimeout(() => {
              menuStatus.textContent = 'language-applied: English (US)';
            }, 80);
          });
          const dupA = document.createElement('button');
          dupA.id = 'dup-action-a';
          dupA.type = 'button';
          dupA.dataset.clicks = '0';
          dupA.textContent = 'Duplicate action';
          dupA.addEventListener('click', () => {
            dupA.dataset.clicks = String(Number(dupA.dataset.clicks || 0) + 1);
          });
          const dupB = document.createElement('button');
          dupB.id = 'dup-action-b';
          dupB.type = 'button';
          dupB.dataset.clicks = '0';
          dupB.textContent = 'Duplicate action';
          dupB.addEventListener('click', () => {
            dupB.dataset.clicks = String(Number(dupB.dataset.clicks || 0) + 1);
          });
          menuSlot.append(hiddenItem, visibleItem, dupA, dupB);
        }, 80);
      });
    </script>
  </body>
</html>`
}

function annotationFixtureHtml(next = false) {
  const text = next ? 'Next annotation page' : 'Selectable browser annotation text'
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${text}</title>
    <style>
      body { margin: 0; padding: 96px 24px 24px; font-family: system-ui, sans-serif; }
      #annotation-text { margin: 0 0 24px; font-size: 18px; }
      #annotation-button, #annotation-button-replaced { display: block; font: inherit; padding: 8px 12px; }
    </style>
  </head>
  <body>
    <p id="annotation-text">${text}</p>
    <button id="annotation-button" type="button">Annotation design target</button>
    <script>
      if (sessionStorage.getItem('annotation-target-replaced') === '1') {
        const replacement = document.createElement('button')
        replacement.id = 'annotation-button-replaced'
        replacement.type = 'button'
        replacement.textContent = 'Updated annotation target'
        document.getElementById('annotation-button').replaceWith(replacement)
      }
    </script>
  </body>
</html>`
}

function dialogFixtureHtml() {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Browser dialog fixture</title></head>
  <body>
    <h1>Browser dialog fixture</h1>
    <button id="dialog-alert" type="button">Show alert</button>
    <button id="dialog-confirm" type="button">Show confirm</button>
    <button id="dialog-navigate" type="button">Confirm and navigate</button>
    <button id="dialog-navigate-away" type="button">Navigate then show late dialog</button>
    <output id="dialog-result">idle</output>
    <script>
      const params = new URLSearchParams(location.search)
      const result = document.getElementById('dialog-result')
      document.body.dataset.navigated = params.get('navigated') || ''
      document.body.dataset.late = params.get('late') || ''
      if (params.get('late') === '1') {
        result.textContent = confirm('Late dialog after navigation')
          ? 'late-accepted'
          : 'late-dismissed'
      }
      document.getElementById('dialog-alert').addEventListener('click', () => {
        alert('Approve browser alert')
        result.textContent = 'alert-dismissed'
      })
      document.getElementById('dialog-confirm').addEventListener('click', () => {
        result.textContent = confirm('Approve browser confirm')
          ? 'confirm-accepted'
          : 'confirm-dismissed'
      })
      document.getElementById('dialog-navigate').addEventListener('click', () => {
        if (confirm('Navigate after dialog')) location.search = '?dialogs&navigated=1'
        else result.textContent = 'navigation-dismissed'
      })
      document.getElementById('dialog-navigate-away').addEventListener('click', () => {
        location.search = '?dialogs&late=1'
      })
    </script>
  </body>
</html>`
}

function localFixtureHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${LOCAL_FILE_TEXT}</title>
  </head>
  <body>
    <h1>${LOCAL_FILE_TEXT}</h1>
  </body>
</html>`
}

function visibilityFixtureHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" /><title>Browser visibility fixture</title>
    <style>
      iframe { display:block; width:240px; height:50px; border:0; }
      .formatted-text::first-letter { text-transform: uppercase; }
    </style>
  </head>
  <body data-hidden-edits="0">
    <div style="opacity:0"><input id="hidden-first-match" class="visibility-match" aria-label="Hidden first match" /><p>Browser ready text</p></div>
    <div style="display:contents;opacity:0">
      <form>
        <input type="hidden" name="hidden" value="metadata" />
        <input type="hidden" name="tagName" value="fixture" />
        <input type="hidden" name="parentElement" />
        <input type="hidden" name="assignedSlot" />
        <input type="hidden" name="ownerDocument" />
        <input type="hidden" name="parentNode" />
        <label>Visible field <input id="visible-field" class="visibility-match" /></label>
        <p id="visible-wait-text" style="opacity:0">Browser <strong>ready</strong> text<span style="opacity:0"> hidden suffix</span></p>
      </form>
    </div>
    <div id="visible-shadow-host"></div>
    <iframe id="visible-frame" title="Visible frame" srcdoc="<input aria-label=&quot;Visible frame field&quot;>"></iframe>
    <iframe title="Zero-size frame" style="width:0;height:0;border:2px solid" srcdoc="<input aria-label=&quot;Zero-size frame field&quot;>"></iframe>
    <div id="adopted-visible-container"></div>
    <div id="adopted-hidden-container" style="opacity:0"></div>
    <div style="opacity:0">
      <iframe id="hidden-frame" title="Hidden frame" srcdoc="<input aria-label=&quot;Hidden frame field&quot;>"></iframe>
      <iframe title="Hidden isolated frame" sandbox srcdoc="<p>Hidden isolated content</p>"></iframe>
      <div id="hidden-shadow-host"></div>
      <label>Hidden ancestor field <input id="hidden-field" /></label>
      <p>Browser ready text</p>
      <p style="display:none">Unrendered layout text</p>
      <div id="visible-popover" popover="manual" style="position:fixed;inset:8px 8px auto auto;margin:0;padding:4px">
        <label>Visible popover field <input id="visible-popover-field" size="10" /></label>
        <p>Top layer ready text</p>
      </div>
    </div>
    <div id="slot-host"><input id="hidden-slotted" aria-label="Hidden slotted field" /></div>
    <p style="transform:scale(0)">Scaled zero-layout text</p>
    <p style="font-size:0;line-height:0">Zero-font text</p>
    <div style="display:contents">Contents rendered text</div>
    <div style="width:0;height:0;overflow:visible"><span>Overflow rendered text</span></div>
    <p class="formatted-text">format<strong>ted match</strong></p>
    <p class="formatted-text">ß<strong>tail</strong></p>
    <p class="formatted-text" lang="tr">i<strong>stanbul</strong></p>
    <p class="formatted-text" style="opacity:0">hid<strong>den formatted</strong></p>
    <output id="result">unchanged</output>
    <script>
      const result = document.getElementById('result');
      let hiddenEdits = 0;
      const reportHiddenChange = () => {
        document.body.dataset.hiddenEdits = String(++hiddenEdits);
      };
      document.getElementById('visible-field').addEventListener('input', event => {
        result.textContent = 'visible field: ' + event.target.value;
        document.getElementById('visible-wait-text').style.opacity = '1';
      });
      document.getElementById('hidden-first-match').addEventListener('input', reportHiddenChange);
      document.getElementById('hidden-field').addEventListener('input', reportHiddenChange);
      document.getElementById('visible-shadow-host').attachShadow({mode:'open'}).innerHTML = '<input aria-label="Visible shadow field">';
      const hiddenShadow = document.getElementById('hidden-shadow-host').attachShadow({mode:'open'});
      hiddenShadow.innerHTML = '<input aria-label="Hidden shadow field"><div popover="manual" style="position:fixed;inset:auto 8px 8px auto;margin:0;padding:4px"><input size="10" aria-label="Visible shadow popover field"></div>';
      hiddenShadow.querySelector('input').addEventListener('input', reportHiddenChange);
      hiddenShadow.querySelector('[popover]').showPopover();
      document.getElementById('visible-popover').showPopover();
      const slotHost = document.getElementById('slot-host');
      slotHost.attachShadow({mode:'open'}).innerHTML = '<div style="opacity:0"><slot></slot></div>';
      slotHost.querySelector('input').addEventListener('input', reportHiddenChange);
      const hiddenFrame = document.getElementById('hidden-frame');
      const observeHiddenFrame = () => hiddenFrame.contentDocument?.querySelector('input')?.addEventListener('input', reportHiddenChange);
      hiddenFrame.addEventListener('load', observeHiddenFrame);
      observeHiddenFrame();
      const sourceFrame = document.getElementById('visible-frame');
      const addAdoptedFields = () => {
        const sourceDoc = sourceFrame.contentDocument;
        if (!sourceDoc?.querySelector('input') || document.getElementById('visible-adopted')) return;
        const adopt = (containerId, id, name, shadow = false) => {
          const parent = sourceDoc.createElement('div');
          parent.id = id + '-parent';
          const field = sourceDoc.createElement('input');
          field.id = id;
          field.setAttribute('aria-label', name);
          if (containerId === 'adopted-hidden-container') field.addEventListener('input', reportHiddenChange);
          const container = shadow ? parent.attachShadow({mode:'open'}) : parent;
          container.appendChild(field);
          document.getElementById(containerId).appendChild(document.adoptNode(parent));
          return parent;
        };
        const visible = adopt('adopted-visible-container', 'visible-adopted', 'Visible adopted field');
        const hidden = adopt('adopted-hidden-container', 'hidden-adopted', 'Hidden adopted field');
        const shadow = adopt('adopted-hidden-container', 'hidden-adopted-shadow', 'Hidden adopted shadow field', true);
        if ([visible, hidden, shadow].every(node => node.ownerDocument === document && !(node instanceof window.Element)) && !(shadow.shadowRoot instanceof window.ShadowRoot)) {
          document.body.setAttribute('data-adopted-realm', 'foreign');
        }
      };
      sourceFrame.addEventListener('load', addAdoptedFields);
      addAdoptedFields();
    </script>
  </body>
</html>`
}

function browserDataCookieFixtureHtml() {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Browser data Cookie fixture</title></head>
  <body>
    <h1>Browser data Cookie fixture</h1>
    <input id="approval-upload-fixture" type="file" />
    <script>
      if (new URLSearchParams(location.search).get('set') === '1') {
        document.cookie = 'wework_browser_data_e2e=present; Path=/';
      }
      let uploadInputRevision = 0;
      Object.defineProperty(globalThis, '__weworkE2eUploadInputRevision', {
        get: () => String(uploadInputRevision)
      });
      Object.defineProperty(globalThis, '__weworkE2eReplaceUploadInput', {
        set(value) {
          if (value !== 'replace') return;
          const old = document.getElementById('approval-upload-fixture');
          const next = document.createElement('input');
          next.id = old.id;
          next.type = 'file';
          old.replaceWith(next);
          uploadInputRevision += 1;
        }
      });
    </script>
  </body>
</html>`
}

function browserDataCacheFixtureHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Browser data cache fixture</title>
    <script src="${BROWSER_DATA_CACHE_RESOURCE_PATH}"></script>
  </head>
  <body><h1>Browser data cache fixture</h1></body>
</html>`
}

export async function waitForBridgeIdentity(executorHome, timeoutMs) {
  const runtimePath = join(executorHome, 'runtime', BRIDGE_RUNTIME_FILE)
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const content = await readFile(runtimePath, 'utf8').catch(() => '')
    if (content) {
      const record = JSON.parse(content)
      if (record.schemaVersion === 1 && record.address && record.token) {
        return {
          baseUrl: `http://${record.address}`,
          token: record.token,
          runtimePath,
          executorHome,
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Timed out waiting for authenticated embedded browser bridge runtime')
}

async function startForeignBridgeRuntime(runtimePath) {
  const server = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: false, error: 'Foreign embedded browser bridge' }))
  })
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolvePromise)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string', 'Foreign bridge did not expose a TCP address')
  await writeFile(
    runtimePath,
    `${JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      address: `127.0.0.1:${address.port}`,
      token: 'foreign-embedded-browser-bridge',
      startedAtUnixMs: Date.now(),
    })}\n`,
    'utf8'
  )
  return () => new Promise(resolvePromise => server.close(resolvePromise))
}

export async function callBridge(identity, payload, label = BROWSER_LABEL) {
  const body = await callBridgeResponse(identity, payload, label)
  assert.equal(body.ok, true, `Bridge action failed: ${JSON.stringify(body)}`)
  return body.data
}

async function callBridgeResponse(identity, payload, label = BROWSER_LABEL) {
  const response = await fetch(`${identity.baseUrl}/browser`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${identity.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ label, ...payload }),
  })
  const body = await response.json()
  assert.equal(response.ok, true, `Bridge HTTP failed: ${JSON.stringify(body)}`)
  return body
}

async function withTimeout(promise, timeoutMs, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

function assertNoticeCenteredInBrowserPanel(noticeMetrics, panelMetrics) {
  const noticeCenter = noticeMetrics.left + noticeMetrics.width / 2
  const panelCenter = panelMetrics.left + panelMetrics.width / 2

  assert.ok(
    Math.abs(noticeCenter - panelCenter) <= 1,
    `Browser notice was not centered in the browser panel: ${JSON.stringify({
      noticeMetrics,
      panelMetrics,
    })}`
  )
  assert.ok(
    noticeMetrics.left >= panelMetrics.left && noticeMetrics.right <= panelMetrics.right,
    `Browser notice exceeded the browser panel width: ${JSON.stringify({
      noticeMetrics,
      panelMetrics,
    })}`
  )
}

async function clearBrowserData(control, clickSelector, timeoutMs) {
  const [notice] = JSON.parse(
    await control.command('getElementMetrics', TRANSIENT_NOTICE_SELECTOR, {
      text: BROWSER_CLEAR_STARTED_TEXT,
      timeoutMs,
      value: JSON.stringify({ clickSelector }),
    })
  )
  await control.command('waitFor', TRANSIENT_NOTICE_SELECTOR, {
    text: BROWSER_CLEAR_COMPLETED_TEXT,
    timeoutMs: 35_000,
  })
  return notice
}

async function openLocalFileViaAddressBar(control, bridgeCall, url, timeoutMs) {
  const before = await bridgeCall({ action: 'pageState', timeoutMs: 5_000 })
  await control.command('waitFor', BROWSER_INPUT_SELECTOR, { visible: true, timeoutMs })
  await control.command('submit', BROWSER_INPUT_SELECTOR, { value: url })
  await waitForValue(
    () => bridgeCall({ action: 'pageState', timeoutMs: 5_000 }),
    state =>
      state &&
      state.url === url &&
      state.documentId !== before.documentId &&
      state.isLoading === false,
    'The local file did not finish loading: ' + url,
    timeoutMs
  )
}

async function waitForControlValue(control, selector, expected, timeoutMs, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if ((await control.command('getValue', selector)) === expected) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

async function verifyRetainedBrowserPanelToggle(control, fixtureUrl) {
  const shell = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
  const key = process.platform === 'darwin' ? 'Meta+Shift+B' : 'Control+Shift+B'
  const timeoutMs = 5_000
  const label = await control.command(
    'getAttribute',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]`,
    { value: 'data-embedded-browser-label', visible: true }
  )
  const host = `[data-wework-browser-webview="${label}"]`
  const webview = `webview[data-wework-browser-label="${label}"]`
  const focusGuest = async () => {
    await control.command('waitFor', webview, { visible: true, timeoutMs })
    await control.command('focusMainWindow', 'body')
    await control.command('focus', webview)
    await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  }
  const motionHost = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-motion-host"]`
  const motion = `${shell} [data-testid="right-workspace-panel-motion"]`
  const nativeMotion = `[data-wework-browser-motion="${label}"]`

  await control.command('setReducedMotion', 'body', { value: 'no-preference' })
  try {
    await control.command('startElementMetricsSampling', 'body', {
      target: [motionHost, shell, motion, nativeMotion, host].join(', '),
      value: String(4 * timeoutMs),
    })
    let sample
    try {
      await focusGuest()
      await control.command('pressWindowKey', 'body', { key, value: label })
      await control.command('waitFor', `${shell}[data-panel-present="false"]`, { timeoutMs })
      await control.command('waitFor', host, { visible: false, timeoutMs })
      await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key })
      await control.command('waitFor', `${shell}[aria-hidden="false"]`, { timeoutMs })
      await control.command('waitFor', host, { visible: true, timeoutMs })
      await control.command('waitFor', `${shell}[data-panel-settled="true"]`, { timeoutMs })
    } finally {
      sample = JSON.parse(await control.command('stopElementMetricsSampling', 'body'))
    }
    assert.equal(sample.expired, false, 'Browser motion sampling expired')
    let closingMotion = false
    let openingMotion = false
    let initialHost
    for (const frame of sample.frames) {
      const hostMotion = frame.elements.find(
        element => element.testId === 'right-workspace-panel-motion-host'
      )
      const panel = frame.elements.find(element => element.testId === 'right-workspace-panel-shell')
      const track = frame.elements.find(
        element => element.testId === 'right-workspace-panel-motion'
      )
      const native = frame.elements.find(
        element => element.testId === 'workspace-browser-electron-motion'
      )
      const guest = frame.elements.find(
        element => element.testId === 'workspace-browser-electron-webview'
      )
      assert.ok(
        panel && track && native && guest,
        'The original panel and browser must remain mounted'
      )
      initialHost ??= guest
      assert.equal(guest.identity, initialHost.identity, 'Toggling must retain the native browser')
      assert.ok(
        Math.abs(guest.width - initialHost.width) <= 1,
        'The native browser must keep its viewport width'
      )
      const slideAnimations = hostMotion?.animations.length
        ? hostMotion.animations
        : panel.animations
      if (
        panel.width > 1 &&
        panel.width < track.width - 1 &&
        slideAnimations.some(animation => animation.state === 'running')
      ) {
        assert.ok(
          Math.abs(native.left - panel.left) <= 2,
          'The native browser and panel must slide together'
        )
        if (panel.ariaHidden === 'true') closingMotion = true
        else openingMotion = true
      }
    }
    assert.ok(
      closingMotion && openingMotion,
      'The retained browser must visibly slide in both directions'
    )
    await waitForControlValue(
      control,
      BROWSER_INPUT_SELECTOR,
      fixtureUrl,
      timeoutMs,
      'Toggling the panel lost the browser URL'
    )
    const sidePanelKey = process.platform === 'win32' ? 'Control+Alt+B' : 'Meta+Alt+B'
    await focusGuest()
    await control.command('pressWindowKey', 'body', { key: sidePanelKey, value: label })
    await control.command('waitFor', `${shell}[aria-hidden="true"]`, { timeoutMs })
    await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key: sidePanelKey })
    await control.command('waitFor', `${shell}[aria-hidden="false"]`, { timeoutMs })
    await control.command('waitFor', host, { visible: true, timeoutMs })
    await control.command('waitFor', `${shell}[data-panel-settled="true"]`, { timeoutMs })
    await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })

    // Verify guest find and match-navigation forwarding, focus-aware switching with
    // conversation find, and hiding/reopening the browser without stale find ownership.
    const isMac = process.platform === 'darwin'
    const findKey = isMac ? 'Meta+F' : 'Control+F'
    const nextMatchKey = isMac ? 'Meta+G' : 'Control+G'
    const previousMatchKey = isMac ? 'Meta+Shift+G' : 'Control+Shift+G'
    const browserFindBar = '[data-testid="workspace-browser-find-bar"]'
    const browserFindInput = '[data-testid="workspace-browser-find-input"]'
    const browserFindCount = '[data-testid="workspace-browser-find-count"]'
    const conversationFindBar = '[data-testid="conversation-find-bar"]'
    const conversationFindInput = '[data-testid="conversation-find-input"]'

    await focusGuest()
    await control.command('pressWindowKey', 'body', { key: findKey, value: label })
    await control.command('waitFor', browserFindInput, { visible: true, timeoutMs })
    await control.command('waitFor', browserFindInput + ':focus', { visible: true, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', conversationFindBar)),
      0,
      'Opening browser find from the guest webview must not open conversation find'
    )
    await control.command('fill', browserFindInput, { value: 'agent' })
    await control.command('waitFor', browserFindCount, { text: '1 / ', timeoutMs })
    const initialFindCount = (await control.command('getText', browserFindCount)).trim()
    assert.match(initialFindCount, /^1 \/ \d+ (?:results|个结果)$/)
    const totalFindMatches = Number(initialFindCount.match(/^1 \/ (\d+)/)?.[1] ?? 0)
    assert.ok(
      totalFindMatches >= 2,
      'Expected multiple browser matches for navigation, got ' + initialFindCount
    )

    await focusGuest()
    await control.command('pressWindowKey', 'body', { key: nextMatchKey, value: label })
    await control.command('waitFor', browserFindCount, { text: '2 / ', timeoutMs })
    await control.command('pressWindowKey', 'body', { key: previousMatchKey, value: label })
    await control.command('waitFor', browserFindCount, { text: '1 / ', timeoutMs })
    if (!isMac) {
      await control.command('pressWindowKey', 'body', { key: 'F3', value: label })
      await control.command('waitFor', browserFindCount, { text: '2 / ', timeoutMs })
      await control.command('pressWindowKey', 'body', { key: 'Shift+F3', value: label })
      await control.command('waitFor', browserFindCount, { text: '1 / ', timeoutMs })
    }

    await control.command('click', ACTIVE_COMPOSER_SELECTOR)
    await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key: findKey })
    await control.command('waitFor', conversationFindInput, { visible: true, timeoutMs })
    await control.command('waitFor', browserFindBar, { visible: false, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', browserFindBar)),
      0,
      'Switching Cmd/Ctrl+F back to the conversation must close browser find'
    )
    assert.equal(
      await control.command('getAttribute', shell, { value: 'aria-hidden' }),
      'false',
      'Searching the conversation must keep the right browser panel open'
    )

    await focusGuest()
    await control.command('pressWindowKey', 'body', { key: findKey, value: label })
    await control.command('waitFor', browserFindInput, { visible: true, timeoutMs })
    await control.command('waitFor', conversationFindBar, { visible: false, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', conversationFindBar)),
      0,
      'Forwarding Cmd/Ctrl+F from the browser guest must dismiss conversation find'
    )

    await control.command('nativePress', browserFindInput, { key: sidePanelKey })
    await control.command('waitFor', shell + '[aria-hidden="true"]', { timeoutMs })
    await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key: findKey })
    await control.command('waitFor', conversationFindInput, { visible: true, timeoutMs })
    await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key: sidePanelKey })
    await control.command('waitFor', shell + '[aria-hidden="false"]', { timeoutMs })
    await control.command('waitFor', host, { visible: true, timeoutMs })
    await control.command('waitFor', shell + '[data-panel-settled="true"]', { timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', browserFindBar)),
      0,
      'Reopening a hidden browser tab must not restore a stale find bar alongside conversation find'
    )
    assert.equal(Number(await control.command('getElementCount', conversationFindBar)), 1)

    await control.command('nativePress', conversationFindInput, { key: 'Escape' })
    await control.command('waitFor', conversationFindBar, { visible: false, timeoutMs })
    await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, { key: findKey })
    await control.command('waitFor', conversationFindInput, { visible: true, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', browserFindBar)),
      0,
      'A reopened retained browser must not claim Cmd/Ctrl+F from the conversation'
    )
    await control.command('nativePress', conversationFindInput, { key: 'Escape' })
    await control.command('waitFor', conversationFindBar, { visible: false, timeoutMs })

    const guestEscapes = () =>
      control.command('getEmbeddedBrowserWindowValue', 'body', {
        value: JSON.stringify({ label, key: '__weworkE2eGuestEscapes' }),
        timeoutMs,
      })
    await focusGuest()
    for (let cycle = 0; cycle < 2; cycle++) {
      await control.command('pressWindowKey', 'body', { key: findKey, value: label })
      await control.command('waitFor', browserFindInput + ':focus', { visible: true, timeoutMs })
      assert.equal(await control.command('getValue', browserFindInput), '')
      await control.command('fill', browserFindInput, { value: 'agent' })
      await control.command('waitFor', browserFindCount, { text: '1 / ', timeoutMs })
      // An annotation temporarily owns Escape while the find bar is hidden.
      await control.command('click', shell + ' [data-testid="workspace-browser-annotate-button"]')
      await control.command(
        'waitFor',
        shell + ' [data-testid="workspace-browser-annotation-close-button"]',
        {
          visible: true,
          timeoutMs,
        }
      )
      await control.command('waitFor', browserFindBar, { visible: false, timeoutMs })
      assert.equal(
        await control.command(
          'nativePress',
          shell + ' [data-testid="workspace-browser-annotation-close-button"]',
          { key: findKey }
        ),
        'workspace-browser-annotation-close-button',
        'The annotation toolbar must keep focus instead of opening conversation find'
      )
      assert.equal(Number(await control.command('getElementCount', conversationFindBar)), 0)
      await focusGuest()
      await control.command('pressWindowKey', 'body', { key: findKey, value: label })
      await waitForValue(
        () =>
          control.command('getEmbeddedBrowserWindowValue', 'body', {
            value: JSON.stringify({ label, key: '__weworkE2eGuestFinds' }),
            timeoutMs,
          }),
        count => count === String(cycle + 1),
        'Page find must leave the annotation shortcut and focus in the guest',
        timeoutMs
      )
      await control.command('pressWindowKey', 'body', { key: 'Escape', value: label })
      await control.command('waitFor', browserFindInput + ':focus', { visible: true, timeoutMs })
      assert.equal(await control.command('getValue', browserFindInput), 'agent')
      await focusGuest()
      await control.command('pressWindowKey', 'body', { key: 'Escape', value: label })
      await control.command('waitFor', browserFindBar, { visible: false, timeoutMs })
      // Sending a second key can refocus the guest, so verify focus before doing so.
      assert.equal(await guestEscapes(), String(cycle), 'Find must consume Esc and keep page focus')
      await control.command('pressWindowKey', 'body', { key: 'Escape', value: label })
      await waitForValue(
        guestEscapes,
        count => count === String(cycle + 1),
        'The focused page must receive Esc when find is closed',
        timeoutMs
      )
    }
  } finally {
    await control.command('setReducedMotion', 'body', { value: 'system' })
  }
}

async function verifyPendingApprovalTakeover(bridgeCall, control, label, timeoutMs) {
  await control.command('setEmbeddedBrowserAgentControlPaused', 'body', {
    value: JSON.stringify({ label, paused: true }),
  })
  await control.command('waitFor', BROWSER_AGENT_RESUME_SELECTOR, { timeoutMs })
  await bridgeCall({ action: 'inspect' })
  await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  await control.command('waitFor', BROWSER_AGENT_RESUME_SELECTOR, { timeoutMs })
  await control.command('click', BROWSER_AGENT_RESUME_SELECTOR)
  await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { timeoutMs })
}

async function verifyBrowserScrollOrigins(bridgeCall, control, timeoutMs) {
  const focus = await bridgeCall({ action: 'focus', selector: '#agent-scroll-box' })
  assert.equal(focus.ok, true)
  const down = await bridgeCall({
    action: 'scroll',
    selector: '#agent-scroll-box',
    options: { direction: 'down', amount: 500 },
  })
  assert.equal(down.ok, true)
  const readOffset = async expression =>
    (await bridgeCall({ action: 'evaluate', expression, timeoutMs: 5_000 })).value
  const boxOffset = 'document.querySelector("#agent-scroll-box").scrollTop'
  assert.ok((await readOffset(boxOffset)) > 0)
  const scrollUp = () =>
    bridgeCall({
      action: 'scroll',
      options: { direction: 'up', amount: 7000 },
      timeoutMs: 5_000,
    })
  const upward = await scrollUp()
  await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  assert.equal(
    Number(await control.command('getElementCount', BROWSER_AGENT_STATUS_SELECTOR)),
    0,
    'Unexpected browser warning: ' + JSON.stringify(upward.error)
  )
  assert.equal(upward.ok, true)
  assert.ok(upward.warnings.some(warning => warning.code === 'nested_scroll_container_selected'))
  const boundary = await scrollUp()
  assert.equal(boundary.ok, true)
  assert.ok(boundary.warnings.some(warning => warning.code === 'scroll_delta_clamped'))
  assert.equal(await readOffset(boxOffset), 0)
  const page = await bridgeCall({
    action: 'scroll',
    x: 0,
    y: 0,
    options: { direction: 'up', amount: 7000 },
    timeoutMs: 5_000,
  })
  assert.equal(page.ok, true, JSON.stringify(page.error))
  assert.ok(page.warnings.some(warning => warning.code === 'body_scroll_fallback'))
  assert.equal(await readOffset('window.scrollY'), 0)
  await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  await control.command('waitFor', BROWSER_AGENT_STATUS_SELECTOR, {
    visible: false,
    timeoutMs: 2_000,
  })
}

async function verifyPendingApprovalWaitTimeout(bridgeCall, control, timeoutMs) {
  const result = await bridgeCall({
    action: 'waitFor',
    options: { condition: { textVisible: 'WEWORK_APPROVAL_ABSENT_TEXT' } },
    timeoutMs: 100,
  })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error?.code, 'wait_timeout', JSON.stringify(result))
  await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  await control.command('waitFor', BROWSER_AGENT_STATUS_SELECTOR, {
    text: 'AI 需要你处理当前页面',
    timeoutMs,
  })
  await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { timeoutMs })
}

async function verifyWaitTimeoutWithoutApproval(bridgeCall, control, timeoutMs) {
  const result = await bridgeCall({
    action: 'waitFor',
    options: { condition: { textVisible: 'WEWORK_APPROVAL_ABSENT_TEXT' } },
    timeoutMs: 100,
  })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.error?.code, 'wait_timeout', JSON.stringify(result))
  await control.command('waitFor', BROWSER_AGENT_STATUS_SELECTOR, {
    text: 'AI 等待页面就绪超时',
    timeoutMs,
  })
  for (const selector of [BROWSER_AGENT_APPROVE_SELECTOR, BROWSER_AGENT_REJECT_SELECTOR]) {
    await control.command('waitFor', selector, { visible: false, timeoutMs })
  }

  const inspected = await bridgeCall({ action: 'inspect' })
  assert.ok(inspected.inspectText.includes('Code editor'))
  await control.command('waitFor', BROWSER_AGENT_STATUS_SELECTOR, { visible: false, timeoutMs })
}

async function beginEditorApproval(invoke, control, text, timeoutMs, previousId = '') {
  const selector = previousId
    ? BROWSER_AGENT_APPROVE_SELECTOR + ':not([data-approval-id="' + previousId + '"])'
    : BROWSER_AGENT_APPROVE_SELECTOR
  return beginBrowserApproval(
    control,
    () => invoke({ action: 'fill', selector: '#script-editor', text }),
    selector,
    timeoutMs
  )
}

async function verifyEditorApprovalPersistence(bridgeCall, control, label, timeoutMs, mcpFill) {
  const editText = 'pipeline regression fixture'
  const first = await beginEditorApproval(mcpFill, control, editText, timeoutMs)
  const readEditor = () => readEditorFixtureState(control, label, timeoutMs)
  assert.deepEqual(await readEditor(), { text: '', edits: 0 })
  const inspected = await bridgeCall({ action: 'inspect' })
  assert.ok(inspected.inspectText.includes('Code editor'))
  await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { visible: true, timeoutMs })
  assert.equal(first.completed(), false)
  console.log(
    '[browser-approval] Original MCP fill remains pending; inspect preserves its controls'
  )
  await verifyPendingApprovalWaitTimeout(bridgeCall, control, timeoutMs)
  await verifyPendingApprovalTakeover(bridgeCall, control, label, timeoutMs)
  await control.command('click', BROWSER_AGENT_APPROVE_SELECTOR)
  const edited = await first.result()
  assert.equal(edited.ok, true, JSON.stringify(edited))
  await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { visible: false, timeoutMs })
  assert.deepEqual(await readEditor(), { text: editText, edits: 1 })
  console.log(
    '[browser-approval] Continue executed the original MCP fill once and returned its result'
  )

  const rejected = await beginEditorApproval(bridgeCall, control, 'rejected change', timeoutMs)
  await control.command('click', BROWSER_AGENT_REJECT_SELECTOR)
  const rejectedResult = await rejected.result()
  assert.equal(rejectedResult.error?.code, 'approval_rejected', JSON.stringify(rejectedResult))
  await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { visible: false, timeoutMs })
  assert.deepEqual(await readEditor(), { text: editText, edits: 1 })

  const earlier = await beginEditorApproval(
    bridgeCall,
    control,
    'earlier pending change',
    timeoutMs
  )
  const latestText = 'latest pending change'
  const latest = await beginEditorApproval(
    bridgeCall,
    control,
    latestText,
    timeoutMs,
    earlier.approvalId
  )
  await bridgeCall({ action: 'inspect' })
  await control.command('waitForDesktopHostEvents', 'body', { timeoutMs })
  assert.equal(
    await control.command('getAttribute', BROWSER_AGENT_APPROVE_SELECTOR, {
      value: 'data-approval-id',
    }),
    latest.approvalId
  )
  await control.command('click', BROWSER_AGENT_APPROVE_SELECTOR)
  const latestResult = await latest.result()
  assert.equal(latestResult.ok, true, JSON.stringify(latestResult))
  assert.equal(
    earlier.completed(),
    false,
    'Approving the latest operation must not approve the earlier one'
  )
  await control.command(
    'waitFor',
    BROWSER_AGENT_REJECT_SELECTOR + '[data-approval-id="' + earlier.approvalId + '"]',
    { timeoutMs }
  )
  await control.command('click', BROWSER_AGENT_REJECT_SELECTOR)
  const earlierResult = await earlier.result()
  assert.equal(earlierResult.error?.code, 'approval_rejected', JSON.stringify(earlierResult))
  await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { visible: false, timeoutMs })
  assert.deepEqual(await readEditor(), { text: latestText, edits: 2 })
  console.log('[browser-approval] Separate pending operations settle independently without retries')
}

async function verifyHiddenApprovalHandoff(
  control,
  identity,
  label,
  taskTabId,
  fixtureUrl,
  timeoutMs
) {
  await control.command('setEmbeddedBrowserWindowValue', 'body', {
    value: JSON.stringify({ label, key: '__weworkE2eAnimationProbe', value: 'start' }),
    timeoutMs,
  })
  await callBridge(identity, { action: 'inspect' }, label)
  const finished = await callBridge(
    identity,
    {
      action: 'waitFor',
      options: { condition: { selectorAttached: 'body[data-animation-finished="true"]' } },
      timeoutMs: 5_000,
    },
    label
  )
  assert.equal(finished.ok, true, 'The concealed browser animation did not finish naturally')
  const elapsed = await callBridge(
    identity,
    {
      action: 'evaluate',
      expression: 'Number(document.body.dataset.animationElapsed)',
    },
    label
  )
  assert.ok(elapsed.value >= 550, 'A read-only browser operation completed the animation early')

  await withBrowserMcp(identity, label, async callTool => {
    const selector = '#background-code-editor'
    const text = 'approved background fixture'
    const readEditor = async () =>
      (
        await callBridge(
          identity,
          {
            action: 'evaluate',
            expression: `({text:document.querySelector('${selector}').value,edits:Number(document.querySelector('${selector}').dataset.edits || 0)})`,
          },
          label
        )
      ).value
    const pending = await beginBrowserApproval(
      control,
      async () => parseToolJson(await callTool('browser_fill', { selector, text })),
      FLOATING_APPROVE_SELECTOR,
      timeoutMs
    )
    const url = new URL(fixtureUrl)
    await control.command('waitFor', FLOATING_APPROVAL_SELECTOR, {
      text: `${url.host}${url.pathname}`,
      timeoutMs,
    })
    assert.deepEqual(await readEditor(), { text: '', edits: 0 })
    await control.command('click', '[data-testid="browser-agent-approval-settings-button"]')
    await control.command('waitFor', '[data-testid="browser-settings-page"]', { timeoutMs })
    assert.equal(
      pending.completed(),
      false,
      'Opening settings must not decide the pending operation'
    )
    await control.command('click', '[data-testid="settings-back-button"]')
    await restoreBrowserTask(control, taskTabId, timeoutMs, TASK_TAB_STRIP)
    await control.command(
      'waitFor',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${pending.approvalId}"]`,
      { timeoutMs }
    )
    await control.command('waitFor', FLOATING_APPROVAL_SELECTOR, { visible: false, timeoutMs })
    assert.deepEqual(await readEditor(), { text: '', edits: 0 })
    await control.command(
      'click',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${pending.approvalId}"]`
    )
    assert.equal((await pending.result()).ok, true)
    assert.deepEqual(await readEditor(), { text, edits: 1 })

    const rejected = await beginBrowserApproval(
      control,
      async () =>
        parseToolJson(
          await callTool('browser_fill_and_inspect', { selector, text: 'rejected fixture' }, true)
        ),
      `${BROWSER_AGENT_REJECT_SELECTOR}:not([data-approval-id="${pending.approvalId}"])`,
      timeoutMs
    )
    await control.command(
      'click',
      `${BROWSER_AGENT_REJECT_SELECTOR}[data-approval-id="${rejected.approvalId}"]`
    )
    const rejectedResult = await rejected.result()
    assert.equal(rejectedResult.error?.code, 'approval_rejected')
    assert.equal(rejectedResult.wait, undefined, 'An unapproved action must stop the combined tool')
    assert.equal(rejectedResult.inspect, undefined)

    const changed = await beginBrowserApproval(
      control,
      async () =>
        parseToolJson(
          await callTool('browser_fill', { selector, text: 'unapproved replacement' }, true)
        ),
      `${BROWSER_AGENT_APPROVE_SELECTOR}:not([data-approval-id="${rejected.approvalId}"])`,
      timeoutMs
    )
    await control.command('setEmbeddedBrowserWindowValue', 'body', {
      value: JSON.stringify({ label, key: '__weworkE2eReplaceBackgroundEditor', value: 'replace' }),
      timeoutMs,
    })
    await control.command(
      'click',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${changed.approvalId}"]`
    )
    assert.equal((await changed.result()).error?.code, 'approval_target_changed')
    assert.deepEqual(await readEditor(), { text, edits: 1 })

    const selection = await beginBrowserApproval(
      control,
      async () =>
        parseToolJson(
          await callTool('browser_click', { selector: '#review-selection-label' }, true)
        ),
      `${BROWSER_AGENT_APPROVE_SELECTOR}:not([data-approval-id="${changed.approvalId}"])`,
      timeoutMs
    )
    await control.command('setEmbeddedBrowserWindowValue', 'body', {
      value: JSON.stringify({ label, key: '__weworkE2eRefreshReviewSelection', value: 'refresh' }),
      timeoutMs,
    })
    await control.command(
      'click',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${selection.approvalId}"]`
    )
    assert.equal((await selection.result()).error?.code, 'approval_target_changed')
    const checked = await callBridge(
      identity,
      { action: 'evaluate', expression: 'document.querySelector("#review-selection").checked' },
      label
    )
    assert.equal(checked.value, false)
    await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, { visible: false, timeoutMs })

    const help = parseToolJson(
      await callTool('browser_batch', {
        steps: [{ action: 'click', selector: '#review-help' }],
        timeoutMs: 3_000,
      })
    )
    assert.equal(help.ok, true)
    const helpState = await callBridge(
      identity,
      {
        action: 'evaluate',
        expression:
          '({opened: document.querySelector("#review-help").dataset.opened, checked:document.querySelector("#review-selection").checked})',
      },
      label
    )
    assert.deepEqual(helpState.value, { opened: 'true', checked: false })

    const readSelection = async () =>
      (
        await callBridge(
          identity,
          {
            action: 'evaluate',
            expression:
              '({value:document.querySelector("#review-option").value,changes:Number(document.querySelector("#review-option").dataset.changes || 0)})',
          },
          label
        )
      ).value
    for (const refresh of [false, true]) {
      const optionApproval = await beginBrowserApproval(
        control,
        async () =>
          parseToolJson(
            await callTool(
              'browser_select_option',
              { selector: '#review-option', by: 'index', values: [refresh ? '0' : '1'] },
              refresh
            )
          ),
        BROWSER_AGENT_APPROVE_SELECTOR,
        timeoutMs
      )
      if (refresh) {
        await control.command('setEmbeddedBrowserWindowValue', 'body', {
          value: JSON.stringify({
            label,
            key: '__weworkE2eRefreshReviewOptions',
            value: 'refresh',
          }),
          timeoutMs,
        })
        assert.deepEqual(await readSelection(), { value: 'app', changes: 1 })
      }
      await control.command(
        'click',
        `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${optionApproval.approvalId}"]`
      )
      const result = await optionApproval.result()
      if (refresh) assert.equal(result.error?.code, 'approval_target_changed')
      else assert.equal(result.ok, true)
      assert.deepEqual(await readSelection(), { value: 'app', changes: 1 })
      await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, {
        visible: false,
        timeoutMs,
      })
    }

    const batchSteps = [{ action: 'fill', selector, text: 'approved batch fixture' }]
    const expired = parseToolJson(
      await callTool('browser_batch', { steps: batchSteps, timeoutMs: 2_000 }, true)
    )
    assert.equal(expired.error?.code, 'approval_expired')
    const settingsButton = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-agent-settings-button"]`
    await control.command('waitFor', BROWSER_AGENT_APPROVE_SELECTOR, {
      visible: false,
      timeoutMs,
    })
    await control.command('waitFor', BROWSER_AGENT_REJECT_SELECTOR, {
      visible: false,
      timeoutMs,
    })
    await control.command('waitFor', settingsButton, { timeoutMs })
    assert.deepEqual(await readEditor(), { text, edits: 1 })
    const retried = await beginBrowserApproval(
      control,
      async () => parseToolJson(await callTool('browser_batch', { steps: batchSteps })),
      BROWSER_AGENT_APPROVE_SELECTOR,
      timeoutMs
    )
    await control.command(
      'click',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${retried.approvalId}"]`
    )
    assert.equal((await retried.result()).ok, true)
    await control.command('waitFor', settingsButton, { visible: false, timeoutMs })
    assert.deepEqual(await readEditor(), { text: 'approved batch fixture', edits: 2 })
  })
}

async function waitForElementCount(control, selector, expected, timeoutMs, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (Number(await control.command('getElementCount', selector)) === expected) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

async function waitForVisibleSingleElement(control, selector, timeoutMs, message) {
  const startedAt = Date.now()
  let metrics = []
  while (Date.now() - startedAt < timeoutMs) {
    metrics = JSON.parse(await control.command('getElementMetrics', selector))
    if (metrics.length === 1 && metrics[0].width > 1 && metrics[0].height > 1) {
      return metrics[0]
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const diagnostics = {
    appShell: JSON.parse(await control.command('getElementMetrics', '[data-testid="app-shell"]')),
    appShellHeight: await control.command('getInlineStyle', '[data-testid="app-shell"]', {
      value: 'height',
    }),
    routeHost: JSON.parse(
      await control.command('getElementMetrics', '[data-testid="app-route-host"]')
    ),
    activeTaskSurface: JSON.parse(
      await control.command(
        'getElementMetrics',
        '[data-workspace-tab-content][aria-hidden="false"]'
      )
    ),
    desktopWorkbenchSurface: JSON.parse(
      await control.command(
        'getElementMetrics',
        '[data-workspace-tab-content][aria-hidden="false"] [data-testid="desktop-workbench-surface"]'
      )
    ),
    activeWorkbench: JSON.parse(
      await control.command('getElementMetrics', ACTIVE_WORKBENCH_SELECTOR)
    ),
    browserHost: metrics,
    browserPanel: JSON.parse(
      await control.command(
        'getElementMetrics',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]`
      )
    ),
    rightPanelShell: JSON.parse(
      await control.command(
        'getElementMetrics',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
      )
    ),
    rightPanelShellAriaHidden: await control.command(
      'getAttribute',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`,
      { value: 'aria-hidden' }
    ),
    rightPanelShellWidth: await control.command(
      'getInlineStyle',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`,
      { value: 'width' }
    ),
  }
  throw new Error(`${message}: ${JSON.stringify(diagnostics)}`)
}

async function waitForRuntimeTaskId(control, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    const taskId = snapshot.workbench?.currentRuntimeTask?.taskId
    if (taskId) return taskId
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Timed out waiting for the embedded-browser setup to create a local task')
}

async function waitForRuntimeTask(control, expectedTaskId, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    if (snapshot.workbench?.currentRuntimeTask?.taskId === expectedTaskId) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for runtime task ${expectedTaskId}`)
}

async function waitForDifferentRuntimeTaskId(control, previousTaskId, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    const taskId = snapshot.workbench?.currentRuntimeTask?.taskId
    if (taskId && taskId !== previousTaskId) return taskId
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for a runtime task different from ${previousTaskId}`)
}

async function withBrowserMcp(identity, label, callback) {
  const executorPath =
    desktopScenarioExecutorBinary ||
    process.env.WEWORK_E2E_EXECUTOR_BIN ||
    join(
      repoDir,
      'executor',
      'target',
      'debug',
      process.platform === 'win32' ? 'wegent-executor.exe' : 'wegent-executor'
    )
  const child = spawn(executorPath, ['browser-mcp-server'], {
    cwd: repoDir,
    env: {
      ...process.env,
      WEGENT_EXECUTOR_HOME: identity.executorHome,
      WEGENT_EXECUTOR_LOG_DIR: dirname(identity.runtimePath),
      WEWORK_EMBEDDED_BROWSER_BRIDGE_URL: identity.baseUrl,
      WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN: identity.token,
      WEWORK_EMBEDDED_BROWSER_BRIDGE_RUNTIME_FILE: identity.runtimePath,
      WEWORK_EMBEDDED_BROWSER_LABEL: label,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  const pending = new Map()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const message = JSON.parse(line)
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
      else waiter.resolve(message.result)
    }
  })

  let nextId = 1
  const request = (method, params = {}) => {
    const id = nextId++
    const response = new Promise((resolvePromise, reject) => {
      pending.set(id, { resolve: resolvePromise, reject })
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return withTimeout(response, 30_000, `Timed out waiting for MCP ${method}`)
  }
  const callTool = async (name, args = {}, expectError = false) => {
    const result = await request('tools/call', {
      name,
      arguments: { ...args, includeJson: true },
    })
    assert.equal(
      result.isError,
      expectError,
      `${name} returned an unexpected result: ${JSON.stringify(result)}`
    )
    const text = result.content?.[0]?.text ?? ''
    assert.ok(text.trim(), `${name} returned empty text: ${JSON.stringify(result)}`)
    return text
  }

  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'embedded-browser-agent-e2e', version: '1.0.0' },
    })
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    )
    return await callback(callTool)
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    await writeFile(join(dirname(identity.runtimePath), 'direct-browser-mcp.stderr.log'), stderr, {
      flag: 'a',
    })
    assert.equal(stderr.includes('lifecycle=fatal'), false, stderr)
    assert.ok(
      stderr.includes(`bridge_url=${identity.baseUrl}`),
      `MCP server did not use the injected bridge URL. stderr:\n${stderr}`
    )
  }
}

async function verifyBatchCloseAndRename(run, control, fixtureUrl, target, timeoutMs) {
  const last =
    '[data-testid="right-workspace-tabs-viewport"] > [role="tab"][data-testid^="right-workspace-browser-tab-"]:last-child:not([aria-selected="true"])'
  const visible = { visible: true, timeoutMs }
  await control.command('waitFor', last, visible)
  const id = await control.command('getAttribute', last, { value: 'data-testid', visible: true })
  const tab = `[role="tab"][data-testid="${id}"]`
  const extra = new Set()
  for (const i of [1, 2]) {
    const opened = await run('browser_new_tab', {
      url: fixtureUrl + '?close=' + i,
      background: true,
      temporary: true,
      timeoutMs: 8_000,
    })
    extra.add(opened.tabId)
  }
  assert.equal(extra.size, 2)
  await control.command('contextMenu', tab)
  await control.command('clickWhenEnabled', '[data-testid="browser-tab-close-right"]', {
    timeoutMs,
  })
  await waitForValue(
    () => run('browser_tabs'),
    state =>
      !state.tabs.some(item => extra.has(item.tabId)) &&
      state.tabs.some(item => item.tabId === target.tabId && item.documentId === target.documentId),
    'Closing tabs to the right did not preserve the original background document',
    timeoutMs
  )
  await control.command('contextMenu', tab)
  await control.command('clickWhenEnabled', '[data-testid="browser-tab-rename"]', { timeoutMs })
  const input = '[data-testid="browser-tab-title"]'
  await control.command('waitFor', input, visible)
  await control.command('fill', input, { value: 'SavedCaptions' })
  await control.command('clickWhenEnabled', '[data-testid="browser-tab-save-name"]', { timeoutMs })
  await control.command('waitFor', tab, { ...visible, text: 'SavedCaptions' })
}

async function verifyScopedBrowserTab(
  callTool,
  fixtureUrl,
  control,
  downloadsPath,
  electronUserDataDirectory,
  timeoutMs
) {
  const run = async (name, args, error = false) => parseToolJson(await callTool(name, args, error))
  const initial = await run('browser_tabs')
  const foreground = initial.tabs.find(tab => tab.active)
  assert.ok(foreground?.documentId, 'Expected a foreground document before opening a temporary tab')

  // Opening the same URL must reveal the retained page even when no navigation is needed.
  const shell = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
  await run('browser_hide_panel', { tabId: foreground.tabId })
  await control.command('waitFor', `${shell}[data-panel-present="false"]`, { timeoutMs })
  await waitForValue(
    () => run('browser_tab', { tabId: foreground.tabId }),
    tab => tab.visible === false,
    'The retained browser guest did not become hidden',
    timeoutMs
  )
  await run('browser_open', { url: fixtureUrl })
  await control.command('waitFor', `${shell}[aria-hidden="false"][data-panel-settled="true"]`, {
    timeoutMs,
  })
  const reopened = await waitForValue(
    () => run('browser_tabs'),
    state => state.tabs.some(tab => tab.active && tab.visible),
    'Opening the retained page did not reveal the browser',
    timeoutMs
  )
  assert.equal(reopened.tabs.length, initial.tabs.length)
  const shown = reopened.tabs.find(tab => tab.active)
  assert.equal(shown.tabId, foreground.tabId)
  assert.equal(shown.documentId, foreground.documentId)

  const second = await run('browser_new_tab', {
    url: fixtureUrl + '?captions',
    background: true,
    temporary: true,
    timeoutMs: 8_000,
  })
  const target = { tabId: second.tabId, documentId: second.documentId }
  assert.notEqual(second.tabId, foreground.tabId)
  assert.equal(second.purpose, 'temporary')
  const presentation = await run('browser_present_probe', target)
  assert.equal(presentation.presentation, 'panel')
  assert.equal(presentation.visible, false)
  const visible = await run('browser_tab', { tabId: foreground.tabId })
  assert.equal(visible.active, true)
  assert.equal(visible.documentId, foreground.documentId)

  // Match the background tab by its URL in both search surfaces without navigating.
  const address = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]:not(.hidden) [data-testid="workspace-browser-url-input"]`
  await control.command('fill', address, { value: 'captions' })
  await control.command(
    'waitFor',
    `[data-testid="workspace-browser-switch-option"][title="${fixtureUrl}?captions"]`,
    { visible: true, timeoutMs }
  )
  const composer = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
  const draft = await control.command('getValue', composer)
  try {
    await control.command('fill', composer, { value: '@captions' })
    await control.command('waitFor', `[data-testid="browser-mention-${second.tabId}"]`, {
      visible: true,
      timeoutMs,
    })
    await control.command('fill', composer, { value: '' })
    await verifyBatchCloseAndRename(run, control, fixtureUrl, target, timeoutMs)
    await control.command('fill', composer, { value: '@SavedCaptions' })
    await control.command('waitFor', `[data-testid="browser-mention-${second.tabId}"]`, {
      text: 'SavedCaptions',
      visible: true,
      timeoutMs,
    })
  } finally {
    await control.command('fill', composer, { value: draft })
  }

  // Choosing the full renamed title must switch documents without submitting a web search.
  await control.command('fill', address, { value: 'SavedCaptions' })
  await control.command(
    'clickWhenEnabled',
    `[data-testid="workspace-browser-switch-option"][title="${fixtureUrl}?captions"]`,
    { visible: true, text: 'SavedCaptions', timeoutMs }
  )
  const waitForActiveDocument = tab =>
    waitForValue(
      () => run('browser_tabs'),
      state =>
        state.tabs.some(
          item => item.active && item.tabId === tab.tabId && item.documentId === tab.documentId
        ),
      'Expected the original document to become active for ' + tab.tabId,
      timeoutMs
    )
  await waitForActiveDocument(target)
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForActiveDocument(foreground)

  const match = await run('browser_locate', {
    ...target,
    locator: [{ selector: 'body' }, { role: 'textbox', name: 'Agent name' }],
  })
  assert.equal(match.count, 1)
  assert.ok(match.locatorIdentity)
  const tree = await run('browser_ax_probe', { ...target, maxNodes: 12 })
  assert.equal(tree.kind, 'browser.ax')
  assert.ok(tree.nodes.length > 0 && tree.nodes.length <= 12)
  assert.ok(tree.nodes.every(node => !Object.hasOwn(node, 'value')))
  await verifyBrowserDocumentExports({ control, run, target, downloadsPath, timeoutMs })
  await run('browser_navigate', { ...target, url: fixtureUrl + '?changed', timeoutMs: 8_000 })
  const stale = await run('browser_inspect', target, true)
  assert.equal(stale.error.code, 'stale_tab')
  const staleExport = await run('browser_export_subtitles', target, true)
  assert.equal(staleExport.error.code, 'stale_tab')
  const readTab = () => run('browser_tab', { tabId: second.tabId })
  const changed = await readTab()
  assert.equal(changed.canGoBack, true)
  await run('browser_back', {
    tabId: second.tabId,
    documentId: changed.documentId,
    timeoutMs: 4_000,
  })
  const restored = await readTab()
  assert.equal(restored.canGoForward, true)
  assert.notEqual(restored.documentId, target.documentId)
  await run('browser_forward', {
    tabId: second.tabId,
    documentId: restored.documentId,
    timeoutMs: 4_000,
  })
  const revisited = await readTab()
  assert.equal(revisited.visible, false)
  assert.notEqual(revisited.documentId, changed.documentId)
  const finished = await run('browser_finish_tabs', { keep: [] })
  assert.deepEqual(finished.closed, [second.tabId])
  const remaining = await run('browser_tabs')
  assert.equal(
    remaining.tabs.some(tab => tab.tabId === second.tabId),
    false
  )
  assert.equal(remaining.tabs.find(tab => tab.active)?.documentId, foreground.documentId)
  return verifyBrowserBoundariesAndBookmarks({
    control,
    run,
    foreground,
    fixtureUrl,
    electronUserDataDirectory,
    timeoutMs,
  })
}

async function verifyBrowserDialogEvents(callTool, control, fixtureUrl, timeoutMs) {
  const run = async (name, args, expectError = false) =>
    parseToolJson(await callTool(name, args, expectError))
  const tabs = await run('browser_tabs')
  const foreground = tabs.tabs.find(tab => tab.active)
  assert.ok(foreground?.tabId, 'Expected an active browser tab before dialog checks')
  let createdTabId = ''
  let currentDocumentId = ''
  const target = () => ({ tabId: createdTabId, documentId: currentDocumentId })
  const refreshTarget = async () => {
    const state = await run('browser_tab', { tabId: createdTabId })
    assert.ok(state.documentId, 'Dialog fixture tab did not expose its document identity')
    currentDocumentId = state.documentId
  }
  const waitForResult = async expected => {
    // Chromium's throwOnSideEffect read-only guard rejects getElementById as a
    // potentially side-effectful DOM call. querySelector performs the same read.
    const waited = await run('browser_wait_for', {
      ...target(),
      condition: {
        expression: `document.querySelector('#dialog-result')?.textContent === ${JSON.stringify(expected)}`,
      },
      timeoutMs: 5_000,
    })
    assert.equal(waited.ok, true, JSON.stringify(waited))
    assert.equal(waited.condition?.expressionMatched, true, JSON.stringify(waited))
  }
  const approveClick = async (selector, options, expectError = false) => {
    const pending = await beginBrowserApproval(
      control,
      async () => run('browser_click', { ...target(), selector, ...options }, expectError),
      BROWSER_AGENT_APPROVE_SELECTOR,
      timeoutMs
    )
    await control.command(
      'click',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${pending.approvalId}"]`
    )
    await control.command(
      'waitFor',
      `${BROWSER_AGENT_APPROVE_SELECTOR}[data-approval-id="${pending.approvalId}"]`,
      { visible: false, timeoutMs }
    )
    return pending.result()
  }
  try {
    const created = await run('browser_new_tab', {
      url: `${fixtureUrl}?dialogs`,
      temporary: true,
      timeoutMs: 8_000,
    })
    createdTabId = created.tabId ?? ''
    currentDocumentId = created.documentId ?? ''
    assert.ok(createdTabId && currentDocumentId, 'Dialog fixture tab did not open')

    // Navigation can finish before Electron gives the new guest its first viewport.
    const ready = await run('browser_wait_for', {
      ...target(),
      condition: {
        selectorVisible: '#dialog-alert',
        expression: 'window.innerWidth > 0 && window.innerHeight > 0',
      },
      timeoutMs: 5_000,
    })
    assert.equal(ready.ok, true, JSON.stringify(ready))
    assert.equal(ready.condition?.expressionMatched, true, JSON.stringify(ready))

    const alert = await run('browser_click', {
      ...target(),
      selector: '#dialog-alert',
      expect: 'dialog',
      dialogText: 'Approve browser alert',
      eventTimeoutMs: 5_000,
    })
    assert.equal(alert.ok, true, JSON.stringify(alert))
    assert.equal(alert.kind, 'browser.dialog')
    assert.equal(alert.type, 'alert')
    assert.equal(alert.accepted, false)
    await waitForResult('alert-dismissed')

    const confirm = await approveClick('#dialog-confirm', {
      expect: 'dialog',
      accept: true,
      dialogText: 'Approve browser confirm',
      eventTimeoutMs: 5_000,
    })
    assert.equal(confirm.ok, true, JSON.stringify(confirm))
    assert.equal(confirm.kind, 'browser.dialog')
    assert.equal(confirm.type, 'confirm')
    assert.equal(confirm.accepted, true)
    await waitForResult('confirm-accepted')

    // Electron does not implement window.prompt(); prompt dialog handling is
    // covered by the browser trigger contract test.

    const navigation = await approveClick('#dialog-navigate', {
      expect: 'dialog',
      accept: true,
      dialogText: 'Navigate after dialog',
      waitForNavigation: true,
      eventTimeoutMs: 8_000,
    })
    assert.equal(navigation.ok, true, JSON.stringify(navigation))
    assert.equal(navigation.navigated, true, JSON.stringify(navigation))
    await refreshTarget()
    const navigated = await run('browser_wait_for', {
      ...target(),
      condition: { expression: "document.body.dataset.navigated === '1'" },
      timeoutMs: 5_000,
    })
    assert.equal(navigated.ok, true, JSON.stringify(navigated))

    const reset = await run('browser_navigate', {
      ...target(),
      url: `${fixtureUrl}?dialogs`,
      timeoutMs: 8_000,
    })
    assert.equal(reset.ok, true, JSON.stringify(reset))
    await refreshTarget()

    // Navigation wins the race with the expected dialog: the late dialog belongs to a new
    // document and must be dismissed instead of accepted.
    const late = await approveClick(
      '#dialog-navigate-away',
      {
        expect: 'dialog',
        accept: true,
        dialogText: 'Late dialog after navigation',
        eventTimeoutMs: 8_000,
      },
      true
    )
    assert.equal(late.ok, false, JSON.stringify(late))
    assert.equal(late.error?.code, 'dialog_changed', JSON.stringify(late))
    await refreshTarget()
    const lateState = await run('browser_wait_for', {
      ...target(),
      condition: {
        expression:
          "document.body.dataset.late === '1' && document.querySelector('#dialog-result')?.textContent === 'late-dismissed'",
      },
      timeoutMs: 5_000,
    })
    assert.equal(lateState.ok, true, JSON.stringify(lateState))

    await run('browser_select_tab', { tabId: foreground.tabId })
    await waitForValue(
      () => run('browser_tabs'),
      state => state.tabs.find(tab => tab.active)?.tabId === foreground.tabId,
      'Foreground tab did not activate before dialog cleanup',
      timeoutMs
    )
    const finished = await run('browser_finish_tabs', { keep: [] })
    assert.ok(
      finished.closed.includes(createdTabId),
      `Dialog fixture tab was not released after dialog checks: ${JSON.stringify(finished)}`
    )
    const remaining = await run('browser_tabs')
    assert.equal(
      remaining.tabs.find(tab => tab.active)?.tabId,
      foreground.tabId,
      'Dialog checks did not restore the foreground tab'
    )
    createdTabId = ''
  } finally {
    if (createdTabId) {
      await run('browser_select_tab', { tabId: foreground.tabId }).catch(() => undefined)
      await run('browser_finish_tabs', { keep: [] }).catch(() => undefined)
    }
  }
}

function findNode(inspect, predicate, description) {
  const node = inspect.nodes.find(predicate)
  assert.ok(node, `${description} was not present in inspect result`)
  assert.ok(node.ref, `${description} did not have an inspect ref`)
  return node
}

function findReadonlyNode(inspect, predicate, description) {
  const node = inspect.nodes.find(predicate)
  assert.ok(node, `${description} was not present in inspect result`)
  return node
}

function parseToolJson(text) {
  const marker = 'JSON:\n'
  if (text.includes(marker)) {
    return JSON.parse(text.slice(text.indexOf(marker) + marker.length))
  }
  return JSON.parse(text)
}

export function createDesktopScenario({
  electronUserDataDirectory,
  executorHome,
  restartDesktopApp,
  resultDir,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workspacePath,
}) {
  let cacheResourceRequests = 0
  const downloadsPath = join(resultDir, 'e2e-downloads')

  return {
    electronLaunchArguments: ['--use-fake-device-for-media-stream'],
    requiresNativeCloudAuthorization: CLOUD_ONLY,
    appEnvironment: {
      WEWORK_E2E_DOWNLOADS_DIR: downloadsPath,
    },
    setExecutorBinary(path) {
      desktopScenarioExecutorBinary = path
    },
    async handleHttp(request, response, url) {
      if (await handleBrowserHistoryModelRequest(request, response, url)) return true
      if (await handleBrowserDownloadHttp(request, response, url)) return true
      if (await handlePasswordFixture(request, response, url)) return true
      if (handleBrowserBoundaryHttp(request, response, url)) return true
      if (request.method === 'GET' && url.pathname === REDIRECT_PATH) {
        response.writeHead(302, { location: FIXTURE_PATH })
        response.end()
        return true
      }
      if (request.method === 'GET' && url.pathname === VISIBILITY_FIXTURE_PATH) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(visibilityFixtureHtml())
        return true
      }
      if (request.method === 'GET' && url.pathname === ANNOTATION_FIXTURE_PATH) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(annotationFixtureHtml(url.searchParams.get('next') === '1'))
        return true
      }
      if (request.method === 'GET' && url.pathname === BROWSER_DATA_COOKIE_PATH) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(browserDataCookieFixtureHtml())
        return true
      }
      if (request.method === 'GET' && url.pathname === BROWSER_DATA_CACHE_PATH) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(browserDataCacheFixtureHtml())
        return true
      }
      if (request.method === 'GET' && url.pathname === BROWSER_DATA_CACHE_RESOURCE_PATH) {
        cacheResourceRequests += 1
        response.writeHead(200, {
          'cache-control': 'public, max-age=3600',
          'content-type': 'application/javascript; charset=utf-8',
        })
        response.end(`window.__weworkBrowserDataCacheResource = ${cacheResourceRequests}`)
        return true
      }
      if (request.method !== 'GET' || url.pathname !== FIXTURE_PATH) return false
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(
        url.searchParams.has('dialogs')
          ? dialogFixtureHtml()
          : url.searchParams.has('video-settings')
            ? videoSettingsFixtureHtml(READY_TEXT)
            : fixtureHtml()
      )
      return true
    },

    async verify(control) {
      // Core needs its renderer-only cloud session for startup checks. Switch to
      // the local vault afterwards, including when the runner reseeds on restart.
      const prepareBrowserProfile = async () => {
        if (CLOUD_ONLY) return
        await disconnectDesktopCloud(control)
        await control.command('clickWhenEnabled', '[data-testid="settings-back-button"]')
      }
      await prepareBrowserProfile()
      await ensureExperimentalFeaturesEnabled(control)
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      const fixtureUrl = `${control.url}${FIXTURE_PATH}`
      const redirectUrl = `${control.url}${REDIRECT_PATH}`
      control.setScenario('embedded_browser_setup')
      const captureSetupRendering = createSetupRenderingEvidence(
        control,
        join(resultDir, 'embedded-browser-setup-rendering.json')
      )
      let taskId
      let browserLabel
      let setupCompleted = false
      try {
        await control.command(
          'waitFor',
          '[data-testid="chat-message-input"][contenteditable="true"]',
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await captureSetupRendering('input-ready')
        await control.command(
          'fill',
          '[data-testid="chat-message-input"][contenteditable="true"]',
          {
            value: EMBEDDED_BROWSER_SETUP_PROMPT,
          }
        )
        await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
          enabled: true,
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'press',
          '[data-testid="chat-message-input"][contenteditable="true"]',
          {
            key: 'Enter',
          }
        )
        await captureSetupRendering('submitted')
        taskId = await waitForRuntimeTaskId(control, uiTimeoutMs)
        browserLabel = await verifyTaskBrowserLabel(control, taskId, uiTimeoutMs)
        // The setup includes a real browser tool call and a model continuation.
        // Wait for the same task's completed turn before timing its DOM rendering.
        await waitForWorkbenchDebugState(
          control,
          ({ pane }) =>
            pane?.currentRuntimeTask?.taskId === taskId &&
            pane.status?.isBusy === false &&
            pane.status.taskExecution?.status === 'done' &&
            pane.messageSummary?.lastMessage?.role === 'assistant' &&
            pane.messageSummary.lastMessage.status === 'done' &&
            pane.messageSummary.lastMessage.displayItems?.some(
              item => item.type === 'assistant_text'
            ),
          'The embedded-browser setup model turn did not complete',
          modelResponseTimeoutMs
        )
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: EMBEDDED_BROWSER_SETUP_COMPLETION_TEXT,
          timeoutMs: modelResponseTimeoutMs,
        })
        setupCompleted = true
      } finally {
        try {
          await captureSetupRendering(setupCompleted ? 'assistant-visible' : 'setup-failed')
        } catch (error) {
          console.error(
            '[desktop-e2e] Failed to persist embedded-browser setup rendering evidence',
            {
              name: error instanceof Error ? error.name : 'Error',
            }
          )
          if (setupCompleted) throw error
        }
      }
      let bridgeIdentity = await waitForBridgeIdentity(executorHome, uiTimeoutMs)
      const bridgeCall = payload =>
        withTimeout(
          callBridge(bridgeIdentity, { label: browserLabel, ...payload }),
          (payload.timeoutMs ?? uiTimeoutMs) + 5_000,
          `Timed out waiting for embedded browser bridge action: ${payload.action}`
        )
      const restartBrowser = async url => {
        const previousPid = control.applicationProcessId
        await restartDesktopApp()
        await prepareBrowserProfile()
        assert.notEqual(control.applicationProcessId, previousPid, 'The download host must restart')
        await control.command(
          'clickWhenEnabled',
          `[data-testid="runtime-local-task-row-${taskId}"]`,
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await waitForRuntimeTask(control, taskId, uiTimeoutMs)
        bridgeIdentity = await waitForBridgeIdentity(executorHome, uiTimeoutMs)
        assert.equal((await bridgeCall({ action: 'open', url, timeoutMs: 8_000 })).ok, true)
        const loaded = await bridgeCall({
          action: 'waitFor',
          options: { condition: { selectorVisible: '#download-single' } },
          timeoutMs: 5_000,
        })
        assert.equal(loaded.ok, true, 'The restarted browser must load the download fixture')
      }
      const verifyChromeFocus = (searchOverlayOnly = false) =>
        verifyBrowserChromeFocus({
          control,
          bridgeCall,
          openLocalFile: url => openLocalFileViaAddressBar(control, bridgeCall, url, uiTimeoutMs),
          fixtureUrl,
          address: BROWSER_INPUT_SELECTOR,
          resultDir,
          searchOverlayOnly,
        })
      if (process.env.WEWORK_E2E_BROWSER_SEARCH_OVERLAY_ONLY === 'true')
        return verifyChromeFocus(true)
      if (process.env.WEWORK_E2E_BROWSER_CHROME_FOCUS_ONLY === 'true') return verifyChromeFocus()
      if (process.env.WEWORK_E2E_DOWNLOAD_HISTORY_ONLY === 'true') {
        console.log('[desktop-e2e] Running embedded-browser download history')
        const evidence = await verifyBrowserDownloadHistory({
          bridgeCall,
          restartBrowser,
          control,
          downloadsPath,
          electronUserDataDirectory,
          uiTimeoutMs,
        })
        await writeFile(
          join(resultDir, 'browser-download-history.json'),
          JSON.stringify(evidence, null, 2)
        )
        return
      }
      const originalBridgeRuntime = await readFile(bridgeIdentity.runtimePath, 'utf8')
      const stopForeignBridge = await startForeignBridgeRuntime(bridgeIdentity.runtimePath)
      try {
        control.setScenario('embedded_browser_bridge_collision')
        await control.command(
          'fill',
          '[data-testid="chat-message-input"][contenteditable="true"]',
          {
            value: EMBEDDED_BROWSER_BRIDGE_COLLISION_PROMPT,
          }
        )
        await control.command(
          'press',
          '[data-testid="chat-message-input"][contenteditable="true"]',
          {
            key: 'Enter',
          }
        )
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: EMBEDDED_BROWSER_BRIDGE_COLLISION_COMPLETION_TEXT,
          timeoutMs: uiTimeoutMs,
        })
      } finally {
        await writeFile(bridgeIdentity.runtimePath, originalBridgeRuntime, 'utf8')
        await stopForeignBridge()
      }
      const firstTaskRowSelector = `[data-testid="runtime-local-task-row-${taskId}"]`
      control.setScenario('fresh_chat')
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command(
        'waitFor',
        '[data-testid="chat-message-input"][contenteditable="true"]',
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('fill', '[data-testid="chat-message-input"][contenteditable="true"]', {
        value: FRESH_CHAT_PROMPT,
      })
      await control.command('press', '[data-testid="chat-message-input"][contenteditable="true"]', {
        key: 'Enter',
      })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: FRESH_CHAT_COMPLETION_TEXT,
        timeoutMs: modelResponseTimeoutMs,
      })
      const backgroundTaskId = await waitForDifferentRuntimeTaskId(control, taskId, uiTimeoutMs)
      const backgroundBrowserLabel = await readBrowserPanelLabel(
        control,
        ACTIVE_WORKBENCH_SELECTOR,
        uiTimeoutMs
      )
      await control.command('click', firstTaskRowSelector)
      await waitForRuntimeTask(control, taskId, uiTimeoutMs)
      const videoSettingsUrl = `${fixtureUrl}?video-settings`
      const verifyTaskSwitchDuringClick = async () => {
        const secondTaskRow = `[data-testid="runtime-local-task-row-${backgroundTaskId}"]`
        const evidence = await verifyInterleavedVideoSettings({
          withTaskBrowser: (label, run) => withBrowserMcp(bridgeIdentity, label, run),
          parseToolJson,
          first: browserLabel,
          second: backgroundBrowserLabel,
          url: videoSettingsUrl,
          armTaskSwitch: async () => {
            const cursor = `[data-wework-browser-webview^="${browserLabel}"] ${BROWSER_AGENT_CURSOR_SELECTOR}`
            await waitForElementCount(
              control,
              cursor,
              0,
              uiTimeoutMs,
              'Old task cursor remained visible'
            )
            const started = Promise.withResolvers()
            const switched = control.command(
              'clickWhenEnabled',
              `body:has(${cursor}) ${secondTaskRow}`,
              { timeoutMs: 5_000, onStarted: started.resolve }
            )
            await Promise.race([started.promise, switched])
            return { switched }
          },
          assertSecondActive: () => waitForRuntimeTask(control, backgroundTaskId, 5_000),
        })
        await writeFile(
          join(resultDir, 'interleaved-video-settings.json'),
          JSON.stringify(evidence, null, 2)
        )
        await control.command('click', firstTaskRowSelector)
        await waitForRuntimeTask(control, taskId, uiTimeoutMs)
      }
      if (process.env.WEWORK_E2E_INTERLEAVED_VIDEO_SETTINGS_ONLY === 'true') {
        return verifyTaskSwitchDuringClick()
      }
      const backgroundOpenResult = await withTimeout(
        callBridge(
          bridgeIdentity,
          {
            action: 'open',
            label: backgroundBrowserLabel,
            url: videoSettingsUrl,
            timeoutMs: 8_000,
          },
          backgroundBrowserLabel
        ),
        8_000,
        'The unloaded runtime task did not bootstrap its task-scoped browser'
      )
      assert.equal(
        backgroundOpenResult.ok,
        true,
        `The unloaded runtime task browser open failed: ${JSON.stringify(backgroundOpenResult)}`
      )
      const backgroundPolicy = JSON.parse(
        await control.command('getWindowBackgroundPolicy', 'body', {
          value: backgroundBrowserLabel,
        })
      )
      assert.equal(
        backgroundPolicy.backgroundThrottling,
        process.platform === 'win32',
        'The task browser did not inherit the workbench background execution policy'
      )
      const backgroundInspect = await callBridge(
        bridgeIdentity,
        {
          action: 'inspect',
          options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          timeoutMs: 5_000,
        },
        backgroundBrowserLabel
      )
      assert.ok(
        backgroundInspect.inspectText.includes(READY_TEXT),
        'The unloaded runtime task browser did not load the requested page'
      )
      await withBrowserMcp(bridgeIdentity, backgroundBrowserLabel, async callTool => {
        const resized = parseToolJson(await callTool('browser_resize', { width: 390, height: 844 }))
        assert.deepEqual(resized, {
          ok: true,
          kind: 'browser.viewport',
          mode: 'fixed',
          width: 390,
          height: 844,
        })
        const actual = parseToolJson(
          await callTool('browser_evaluate', {
            expression: '({ width: window.innerWidth, height: window.innerHeight })',
          })
        )
        assert.deepEqual(actual.value, { width: 390, height: 844 })
        const reset = parseToolJson(await callTool('browser_resize', { reset: true }))
        assert.equal(reset.mode, 'panel')
      })
      const activeTaskAfterBackgroundOpen = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      ).workbench?.currentRuntimeTask?.taskId
      assert.equal(
        activeTaskAfterBackgroundOpen,
        taskId,
        'Opening a browser for an unloaded runtime task changed the active task'
      )
      await control.command('click', `[data-testid="runtime-local-task-row-${backgroundTaskId}"]`)
      await waitForRuntimeTask(control, backgroundTaskId, uiTimeoutMs)
      await control.command('waitFor', BROWSER_INPUT_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        videoSettingsUrl,
        uiTimeoutMs,
        'The background browser request was not restored with its runtime task'
      )
      await waitForVisibleSingleElement(
        control,
        BROWSER_NATIVE_VIEW_SELECTOR,
        5_000,
        'Restoring the task did not expand its browser panel'
      )
      await withBrowserMcp(bridgeIdentity, backgroundBrowserLabel, callTool =>
        verifyRestoredVideoSettings(callTool, parseToolJson)
      )
      await control.command('click', '[data-testid="right-workspace-browser-tab-1-close-button"]')
      await control.command('click', firstTaskRowSelector)
      await waitForRuntimeTask(control, taskId, uiTimeoutMs)
      control.setScenario('embedded_browser_bridge_collision')
      const firstTaskTabId = await control.command('getAttribute', ACTIVE_TASK_TAB, {
        value: 'data-tab-id',
        visible: true,
      })
      assert.ok(firstTaskTabId, 'The browser task did not expose its workspace tab identity')
      await control.command('click', '[data-testid="workspace-tab-add"]')
      await control.command('click', '[data-testid="workspace-tab-add-task"]')
      const selectedTab = `${TASK_TAB_STRIP} ${ACTIVE_TASK_TAB}`
      await control.command('waitFor', selectedTab, { visible: true, timeoutMs: uiTimeoutMs })
      const secondTaskTabId = await control.command('getAttribute', selectedTab, {
        value: 'data-tab-id',
        visible: true,
      })
      assert.ok(secondTaskTabId, 'The added task did not expose its workspace tab identity')
      assert.notEqual(
        secondTaskTabId,
        firstTaskTabId,
        'Opening another task tab did not make the browser-owning task inactive'
      )
      const activeBrowserLabel = await readBrowserPanelLabel(
        control,
        `[data-testid="workspace-tab-content-${secondTaskTabId}"]`,
        uiTimeoutMs
      )
      assert.ok(activeBrowserLabel, 'The active task did not expose a browser label')
      assert.notEqual(
        activeBrowserLabel,
        browserLabel,
        'The second task tab reused the inactive task browser label'
      )
      const firstOpenStartedAt = Date.now()
      const firstOpenResult = await withTimeout(
        bridgeCall({
          action: 'open',
          url: fixtureUrl,
          timeoutMs: 8_000,
        }),
        8_000,
        'The inactive task did not bootstrap its task-scoped browser'
      )
      assert.equal(
        firstOpenResult.ok,
        true,
        `The first bridge open from an inactive task failed: ${JSON.stringify(firstOpenResult)}`
      )
      assert.ok(
        Date.now() - firstOpenStartedAt < 8_000,
        'The first bridge open only completed after its tool timeout'
      )
      const inactiveWait = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: READY_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(
        inactiveWait.ok,
        true,
        `The inactive task browser did not finish loading: ${JSON.stringify(inactiveWait)}`
      )
      const inactiveInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      assert.ok(
        inactiveInspect.inspectText.includes(READY_TEXT),
        'The inactive task browser did not load the requested page'
      )
      const selectedTaskAfterBackgroundCalls = await control.command('getAttribute', selectedTab, {
        value: 'data-tab-id',
        visible: true,
      })
      assert.equal(
        selectedTaskAfterBackgroundCalls,
        secondTaskTabId,
        'Inactive task browser calls changed the selected task tab'
      )
      const activeLabelAfterBackgroundCalls = await readBrowserPanelLabel(
        control,
        `[data-testid="workspace-tab-content-${secondTaskTabId}"]`,
        uiTimeoutMs
      )
      assert.equal(
        activeLabelAfterBackgroundCalls,
        activeBrowserLabel,
        'Inactive task browser calls changed the active task browser host'
      )
      const inactiveTaskSurfaceSelector = `[data-testid="workspace-tab-content-${firstTaskTabId}"]`
      const inactiveTaskAriaHidden = await control.command(
        'getAttribute',
        inactiveTaskSurfaceSelector,
        { value: 'aria-hidden' }
      )
      assert.equal(
        inactiveTaskAriaHidden,
        'true',
        'Inactive task browser calls exposed the task surface to accessibility'
      )
      const inactiveTaskClassName = await control.command(
        'getAttribute',
        inactiveTaskSurfaceSelector,
        { value: 'class' }
      )
      assert.match(
        inactiveTaskClassName,
        /(?:^|\s)hidden(?:\s|$)/,
        'Inactive task browser calls made the task surface visible'
      )
      await verifyHiddenApprovalHandoff(
        control,
        bridgeIdentity,
        browserLabel,
        firstTaskTabId,
        fixtureUrl,
        uiTimeoutMs
      )
      await control.command('waitFor', `${selectedTab}[data-tab-id="${firstTaskTabId}"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', `[data-testid="workspace-tab-close-${secondTaskTabId}"]`)
      const closedTaskContentCount = await control.command(
        'getElementCount',
        `[data-testid="workspace-tab-content-${secondTaskTabId}"]`
      )
      assert.equal(
        closedTaskContentCount,
        '0',
        'Closing the second task left its workbench mounted'
      )
      await control.command(
        'waitFor',
        `[data-testid="workspace-tab-content-${firstTaskTabId}"][aria-hidden="false"]`,
        { timeoutMs: uiTimeoutMs }
      )
      const browserMenuButtonCount = await control.command(
        'getElementCount',
        BROWSER_MORE_BUTTON_SELECTOR
      )
      assert.equal(
        browserMenuButtonCount,
        '1',
        'The active task did not retain a unique browser action menu'
      )
      await control.command('waitFor', BROWSER_INPUT_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        fixtureUrl,
        uiTimeoutMs,
        'The first bridge open did not preserve its URL in the browser panel'
      )
      await control.command('waitFor', BROWSER_NATIVE_VIEW_SELECTOR, { timeoutMs: uiTimeoutMs })
      await control.command('finishAnimations', 'body')
      const browserPanelMetrics = await waitForVisibleSingleElement(
        control,
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]`,
        uiTimeoutMs,
        'Browser panel did not become visible'
      )
      const [browserPanelWidth, rightPanelShellWidth] = await Promise.all([
        control.command(
          'getInlineStyle',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]`,
          { value: 'width' }
        ),
        control.command(
          'getInlineStyle',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`,
          { value: 'width' }
        ),
      ])
      assert.ok(
        browserPanelMetrics.width > 1 && browserPanelMetrics.height > 1,
        `Browser panel is not visible: ${JSON.stringify({
          metrics: browserPanelMetrics,
          browserPanelWidth,
          rightPanelShellWidth,
        })}`
      )
      for (let reopenAttempt = 1; reopenAttempt <= 2; reopenAttempt += 1) {
        const closeResult = await bridgeCall({ action: 'close', timeoutMs: 8_000 })
        assert.equal(
          closeResult.ok,
          true,
          `Bridge close before reopen ${reopenAttempt} failed: ${JSON.stringify(closeResult)}`
        )
        const reopenStartedAt = Date.now()
        const reopenResult = await bridgeCall({
          action: 'open',
          url: fixtureUrl,
          timeoutMs: 8_000,
        })
        assert.equal(
          reopenResult.ok,
          true,
          `Bridge reopen ${reopenAttempt} failed: ${JSON.stringify(reopenResult)}`
        )
        assert.ok(
          Date.now() - reopenStartedAt < 8_000,
          `Bridge reopen ${reopenAttempt} only completed after its tool timeout`
        )
        await waitForVisibleSingleElement(
          control,
          BROWSER_NATIVE_VIEW_SELECTOR,
          8_000,
          `Bridge reopen ${reopenAttempt} did not make exactly one active host visible`
        )
        await waitForControlValue(
          control,
          BROWSER_INPUT_SELECTOR,
          fixtureUrl,
          uiTimeoutMs,
          `Bridge reopen ${reopenAttempt} did not preserve its URL in the browser panel`
        )
      }
      const readyWait = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: READY_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(readyWait.ok, true, `Bridge fixture wait failed: ${JSON.stringify(readyWait)}`)
      await verifyBrowserScrollOrigins(bridgeCall, control, uiTimeoutMs)
      await verifyRetainedBrowserPanelToggle(control, fixtureUrl)
      const browserTaskTabId = await control.command('getAttribute', ACTIVE_TASK_TAB, {
        value: 'data-tab-id',
        visible: true,
      })
      assert.ok(browserTaskTabId, 'The embedded browser task did not expose its tab identity')
      const schemeClick = await bridgeCall({
        action: 'click',
        selector: '#scheme-deep-link',
        timeoutMs: 5_000,
      })
      assert.equal(
        schemeClick.ok,
        true,
        `Embedded browser scheme click failed: ${JSON.stringify(schemeClick)}`
      )
      await control.command('waitFor', '[data-tab-kind="board"][aria-selected="true"]', {
        timeoutMs: uiTimeoutMs,
      })
      await restoreBrowserTask(control, browserTaskTabId, uiTimeoutMs)
      await control.command('waitFor', BROWSER_NATIVE_VIEW_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        fixtureUrl,
        uiTimeoutMs,
        'Returning from an embedded browser scheme link did not restore the browser page'
      )

      const fixtureServerUrl = new URL(control.url)
      const schemeLessLocalhostUrl = `localhost:${fixtureServerUrl.port}${FIXTURE_PATH}`
      const normalizedLocalhostUrl = `http://${schemeLessLocalhostUrl}`
      assert.equal(
        await control.command('getAttribute', BROWSER_INPUT_SELECTOR, {
          value: 'autocapitalize',
        }),
        'none',
        'The browser address bar did not disable automatic capitalization'
      )
      assert.equal(
        await control.command('getAttribute', BROWSER_INPUT_SELECTOR, {
          value: 'autocomplete',
        }),
        'off',
        'The browser address bar did not disable autocomplete'
      )
      assert.equal(
        await control.command('getAttribute', BROWSER_INPUT_SELECTOR, {
          value: 'autocorrect',
        }),
        'off',
        'The browser address bar did not disable automatic correction'
      )
      assert.equal(
        await control.command('getAttribute', BROWSER_INPUT_SELECTOR, {
          value: 'spellcheck',
        }),
        'false',
        'The browser address bar did not disable spell checking'
      )
      await control.command('fill', BROWSER_INPUT_SELECTOR, {
        value: schemeLessLocalhostUrl,
      })
      assert.equal(
        await control.command('getValue', BROWSER_INPUT_SELECTOR),
        schemeLessLocalhostUrl,
        'The browser address bar changed lowercase localhost before submission'
      )
      await control.command('submit', BROWSER_INPUT_SELECTOR)
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        normalizedLocalhostUrl,
        uiTimeoutMs,
        'The browser address bar did not default a scheme-less localhost URL to HTTP'
      )
      const localhostWait = await bridgeCall({
        action: 'waitFor',
        // The previous origin serves the same text and the address bar updates
        // before navigation commits. Wait for the target document itself.
        options: {
          condition: {
            textVisible: READY_TEXT,
            expression: `location.href === ${JSON.stringify(normalizedLocalhostUrl)}`,
          },
        },
        timeoutMs: 5_000,
      })
      assert.equal(
        localhostWait.ok,
        true,
        `The HTTP localhost fixture did not load: ${JSON.stringify(localhostWait)}`
      )
      const localhostLocation = await bridgeCall({
        action: 'evaluate',
        expression: 'location.href',
        timeoutMs: 5_000,
      })
      assert.equal(
        localhostLocation.ok,
        true,
        `HTTP localhost location evaluation failed: ${JSON.stringify(localhostLocation)}`
      )
      assert.equal(
        localhostLocation.value,
        normalizedLocalhostUrl,
        'The embedded browser did not navigate to the normalized HTTP URL'
      )
      await new Promise(resolve => setTimeout(resolve, 300))

      const pendingAgentWait = bridgeCall({
        action: 'waitFor',
        text: 'WEWORK_AGENT_STATUS_E2E_NEVER_APPEARS',
        timeoutMs: 4_000,
      })
      await control.command('waitFor', BROWSER_AGENT_TAB_ICON_SELECTOR, {
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(await control.command('getElementCount', BROWSER_AGENT_STATUS_SELECTOR)),
        0,
        'Running agent state should use the tab icon instead of a separate status bar'
      )
      await control.command('setEmbeddedBrowserAgentControlPaused', 'body', {
        value: JSON.stringify({ label: browserLabel, paused: true }),
      })
      await control.command('waitFor', BROWSER_AGENT_RESUME_SELECTOR, { timeoutMs: uiTimeoutMs })
      const pausedClick = await withTimeout(
        bridgeCall({
          action: 'click',
          x: 12,
          y: 12,
          timeoutMs: 2_000,
        }),
        2_500,
        'A pending bridge wait blocked an independent browser request'
      )
      assert.equal(
        pausedClick.ok,
        false,
        `Paused click should be blocked: ${JSON.stringify(pausedClick)}`
      )
      assert.equal(pausedClick.error?.code, 'user_control')
      await control.command('click', BROWSER_AGENT_RESUME_SELECTOR)
      await pendingAgentWait

      const cookieVerificationUrl = `${control.url}${BROWSER_DATA_COOKIE_PATH}`
      const cookieFixtureUrl = `${cookieVerificationUrl}?set=1`
      await bridgeCall({ action: 'open', url: cookieFixtureUrl, timeoutMs: 8_000 })
      await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: 'Browser data Cookie fixture' } },
        timeoutMs: 5_000,
      })
      const cookieBeforeClear = await bridgeCall({
        action: 'evaluate',
        expression: "document.cookie.includes('wework_browser_data_e2e=present')",
        timeoutMs: 5_000,
      })
      assert.equal(
        cookieBeforeClear.ok,
        true,
        `Cookie fixture evaluation failed: ${JSON.stringify(cookieBeforeClear)}`
      )
      assert.equal(cookieBeforeClear.value, true, 'Cookie fixture did not set its test cookie')

      const uploadApprovalFixture = join(resultDir, 'browser-approval-upload.txt')
      await writeFile(uploadApprovalFixture, 'Browser approval test fixture', 'utf8')
      const readProtectedPageState = async () => {
        const state = await bridgeCall({
          action: 'evaluate',
          expression:
            '({cookiePresent: document.cookie.includes("wework_browser_data_e2e=present"), fileCount: document.querySelector("#approval-upload-fixture").files.length})',
        })
        assert.equal(state.ok, true, JSON.stringify(state))
        return state.value
      }
      const originalPageState = { cookiePresent: true, fileCount: 0 }
      const uploadAction = {
        action: 'uploadFile',
        path: uploadApprovalFixture,
        selector: '#approval-upload-fixture',
      }
      const clearAction = { action: 'clearData', kinds: ['cookies'] }
      const settleProtectedAction = async (action, approved, before, after) => {
        const pending = await beginBrowserApproval(
          control,
          () => bridgeCall(action),
          BROWSER_AGENT_REJECT_SELECTOR,
          uiTimeoutMs
        )
        let allow = false
        try {
          assert.deepEqual(await readProtectedPageState(), before)
          allow = approved
        } finally {
          await control.command(
            'click',
            allow ? BROWSER_AGENT_APPROVE_SELECTOR : BROWSER_AGENT_REJECT_SELECTOR
          )
        }
        const result = await pending.result()
        if (approved) assert.equal(result.ok, true, JSON.stringify(result))
        else assert.equal(result.error?.code, 'approval_rejected', JSON.stringify(result))
        assert.deepEqual(await readProtectedPageState(), after)
        await control.command('waitFor', BROWSER_AGENT_REJECT_SELECTOR, {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
      }
      await settleProtectedAction(uploadAction, false, originalPageState, originalPageState)
      await settleProtectedAction(clearAction, false, originalPageState, originalPageState)
      const uploadedPageState = { cookiePresent: true, fileCount: 1 }
      await settleProtectedAction(uploadAction, true, originalPageState, uploadedPageState)
      await settleProtectedAction(clearAction, true, uploadedPageState, {
        cookiePresent: false,
        fileCount: 1,
      })
      const resetCookie = await bridgeCall({
        action: 'open',
        url: `${cookieFixtureUrl}&reset=1`,
        timeoutMs: 8_000,
      })
      assert.equal(resetCookie.ok, true, JSON.stringify(resetCookie))
      assert.deepEqual(await readProtectedPageState(), originalPageState)

      // Navigation cancels the pending approval; replacing the input is checked at approval time.
      const navMismatchPending = await beginBrowserApproval(
        control,
        () => bridgeCall(uploadAction),
        BROWSER_AGENT_REJECT_SELECTOR,
        uiTimeoutMs
      )
      let navigationCompleted = false
      try {
        const navigated = await bridgeCall({
          action: 'open',
          url: cookieVerificationUrl,
          timeoutMs: 8_000,
        })
        assert.equal(navigated.ok, true, JSON.stringify(navigated))
        navigationCompleted = true
      } finally {
        if (
          !navigationCompleted &&
          (await control.command('getElementCount', BROWSER_AGENT_REJECT_SELECTOR)) !== '0'
        ) {
          await control.command('click', BROWSER_AGENT_REJECT_SELECTOR)
        }
      }
      const navMismatchResult = await navMismatchPending.result()
      assert.equal(
        navMismatchResult.error?.code,
        'approval_cancelled',
        JSON.stringify(navMismatchResult)
      )
      assert.deepEqual(await readProtectedPageState(), originalPageState)
      await control.command('waitFor', BROWSER_AGENT_REJECT_SELECTOR, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })

      await bridgeCall({ action: 'open', url: `${cookieFixtureUrl}&reset=2`, timeoutMs: 8_000 })
      assert.deepEqual(await readProtectedPageState(), originalPageState)
      const readUploadInputRevision = () =>
        control.command('getEmbeddedBrowserWindowValue', 'body', {
          value: JSON.stringify({ label: browserLabel, key: '__weworkE2eUploadInputRevision' }),
          timeoutMs: uiTimeoutMs,
        })
      const rejectedDiagnostic = await bridgeCall({
        action: 'evaluate',
        expression: 'globalThis.__weworkE2eReplaceUploadInput = "replace"',
      })
      assert.equal(
        rejectedDiagnostic.error?.code,
        'read_only_expression_rejected',
        JSON.stringify(rejectedDiagnostic)
      )
      const rejectedWait = await bridgeCall({
        action: 'waitFor',
        options: {
          condition: { expression: 'globalThis.__weworkE2eReplaceUploadInput = "replace"' },
        },
        timeoutMs: 5_000,
      })
      assert.equal(
        rejectedWait.error?.code,
        'read_only_expression_rejected',
        JSON.stringify(rejectedWait)
      )
      assert.equal(
        await readUploadInputRevision(),
        '0',
        'Read-only diagnostics must not change the fixture'
      )
      const domMismatchPending = await beginBrowserApproval(
        control,
        () => bridgeCall(uploadAction),
        BROWSER_AGENT_REJECT_SELECTOR,
        uiTimeoutMs
      )
      let inputReplaced = false
      try {
        await control.command('setEmbeddedBrowserWindowValue', 'body', {
          value: JSON.stringify({
            label: browserLabel,
            key: '__weworkE2eReplaceUploadInput',
            value: 'replace',
          }),
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await readUploadInputRevision(),
          '1',
          'The file input replacement must succeed'
        )
        inputReplaced = true
      } finally {
        await control.command(
          'click',
          inputReplaced ? BROWSER_AGENT_APPROVE_SELECTOR : BROWSER_AGENT_REJECT_SELECTOR
        )
      }
      const domMismatchResult = await domMismatchPending.result()
      assert.equal(
        domMismatchResult.error?.code,
        'approval_target_changed',
        JSON.stringify(domMismatchResult)
      )
      assert.deepEqual(await readProtectedPageState(), originalPageState)
      await control.command('waitFor', BROWSER_AGENT_REJECT_SELECTOR, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })

      await control.command('click', BROWSER_MORE_BUTTON_SELECTOR)
      await control.command('waitFor', BROWSER_CLEAR_DATA_SELECTOR, {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', BROWSER_CLEAR_DATA_SELECTOR)
      await control.command('waitFor', BROWSER_CLEAR_COOKIES_SELECTOR, {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      await clearBrowserData(control, BROWSER_CLEAR_COOKIES_SELECTOR, uiTimeoutMs)
      await bridgeCall({ action: 'open', url: cookieVerificationUrl, timeoutMs: 8_000 })
      await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: 'Browser data Cookie fixture' } },
        timeoutMs: 5_000,
      })
      const cookieAfterClear = await bridgeCall({
        action: 'evaluate',
        expression: "document.cookie.includes('wework_browser_data_e2e=present')",
        timeoutMs: 5_000,
      })
      assert.equal(
        cookieAfterClear.ok,
        true,
        `Cookie clear evaluation failed: ${JSON.stringify(cookieAfterClear)}`
      )
      assert.equal(cookieAfterClear.value, false, 'Cookie clear did not remove the fixture cookie')

      const cacheFixtureUrl = `${control.url}${BROWSER_DATA_CACHE_PATH}`
      await bridgeCall({ action: 'open', url: cacheFixtureUrl, timeoutMs: 8_000 })
      await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: 'Browser data cache fixture' } },
        timeoutMs: 5_000,
      })
      assert.equal(cacheResourceRequests, 1, 'Cache fixture did not request its resource once')
      await control.command('click', BROWSER_MORE_BUTTON_SELECTOR)
      await control.command('waitFor', BROWSER_CLEAR_DATA_SELECTOR, {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', BROWSER_CLEAR_DATA_SELECTOR)
      await control.command('waitFor', BROWSER_CLEAR_CACHE_SELECTOR, {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      const [panelMetrics] = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]`
        )
      )
      const noticeMetrics = await clearBrowserData(
        control,
        BROWSER_CLEAR_CACHE_SELECTOR,
        uiTimeoutMs
      )
      assertNoticeCenteredInBrowserPanel(noticeMetrics, panelMetrics)
      await bridgeCall({ action: 'close', timeoutMs: 8_000 })
      await waitForElementCount(
        control,
        BROWSER_NATIVE_VIEW_SELECTOR,
        0,
        uiTimeoutMs,
        'The browser host remained mounted after the bridge close completed'
      )
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        '',
        uiTimeoutMs,
        'The browser address bar did not settle after the bridge close'
      )
      await control.command('fill', BROWSER_INPUT_SELECTOR, { value: cacheFixtureUrl })
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        cacheFixtureUrl,
        uiTimeoutMs,
        'The browser address bar lost the cache fixture URL before submission'
      )
      await control.command('submit', BROWSER_INPUT_SELECTOR)
      await control.command('waitFor', BROWSER_NATIVE_VIEW_SELECTOR, { timeoutMs: uiTimeoutMs })
      await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: 'Browser data cache fixture' } },
        timeoutMs: 5_000,
      })
      assert.equal(cacheResourceRequests, 2, 'Cache clear did not force a resource request')

      const isolatedMcpRuntimePath = join(resultDir, 'embedded-browser-mcp-runtime.json')
      await writeFile(isolatedMcpRuntimePath, originalBridgeRuntime, 'utf8')
      const mcpIdentity = { ...bridgeIdentity, runtimePath: isolatedMcpRuntimePath }
      const mcpResult = await withBrowserMcp(mcpIdentity, browserLabel, async callTool => {
        const openText = await callTool('browser_open_and_inspect', {
          url: redirectUrl,
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          timeoutMs: 8_000,
        })
        assert.ok(
          openText.includes('Combined: open_and_inspect ok=true'),
          `open_and_inspect failed:\n${openText}`
        )
        assert.ok(openText.includes(READY_TEXT))
        const readViewport = async () => {
          const result = parseToolJson(
            await callTool('browser_evaluate', {
              expression: '({ width: window.innerWidth, height: window.innerHeight })',
            })
          )
          assert.equal(result.ok, true)
          return result.value
        }
        const panelViewport = await readViewport()
        const resizeViewport = async (width, height) => {
          const result = parseToolJson(await callTool('browser_resize', { width, height }))
          assert.deepEqual(result, {
            ok: true,
            kind: 'browser.viewport',
            mode: 'fixed',
            width,
            height,
          })
          await waitForControlValue(
            control,
            '[data-testid="workspace-browser-device-width-input"]',
            String(width),
            uiTimeoutMs,
            'Device toolbar did not apply the MCP width'
          )
          await waitForControlValue(
            control,
            '[data-testid="workspace-browser-device-height-input"]',
            String(height),
            uiTimeoutMs,
            'Device toolbar did not apply the MCP height'
          )
          assert.deepEqual(await readViewport(), { width, height })
        }
        await resizeViewport(390, 844)
        await resizeViewport(1440, 900)
        await resizeViewport(1440, 900)
        const invalidResize = await callTool('browser_resize', { width: 390 }, true)
        assert.ok(invalidResize.includes('Specify integer viewport width'))
        assert.deepEqual(await readViewport(), { width: 1440, height: 900 })
        const reset = parseToolJson(await callTool('browser_resize', { reset: true }))
        assert.equal(reset.mode, 'panel')
        assert.deepEqual({ width: reset.width, height: reset.height }, panelViewport)
        await waitForElementCount(
          control,
          '[data-testid="workspace-browser-device-toolbar"]',
          0,
          uiTimeoutMs,
          'Device toolbar remained after MCP resize reset'
        )
        await callTool('browser_wait_for', {
          condition: {
            expression: `window.innerWidth === ${panelViewport.width} && window.innerHeight === ${panelViewport.height}`,
          },
          timeoutMs: 5_000,
        })
        assert.deepEqual(await readViewport(), panelViewport)
        const inspectText = await callTool('browser_inspect', {
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          timeoutMs: 8_000,
        })
        const inspectJson = parseToolJson(inspectText)
        const mcpInputNode = findNode(
          inspectJson,
          node => node.role === 'textbox' && node.name === 'Agent name',
          'MCP Agent name textbox'
        )
        const mcpButtonNode = findNode(
          inspectJson,
          node => node.role === 'button' && node.name === 'Run agent form',
          'MCP run button'
        )

        const fillText = await callTool('browser_fill', {
          ref: mcpInputNode.ref,
          text: 'Alpha Beta',
          timeoutMs: 8_000,
        })
        const fillJson = parseToolJson(fillText)
        assert.equal(fillJson.action, 'fill')
        assert.equal(fillJson.ok, true)
        assert.equal(fillJson.effect.valueChanged, true)

        const clickText = await callTool('browser_click', {
          ref: mcpButtonNode.ref,
          timeoutMs: 8_000,
        })
        const clickJson = parseToolJson(clickText)
        assert.equal(clickJson.action, 'click')
        assert.equal(clickJson.ok, true)
        assert.equal(clickJson.effect.domChanged, true)
        const waitText = await callTool('browser_wait_and_inspect', {
          condition: { textVisible: CLICKED_TEXT },
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          timeoutMs: 5_000,
        })
        assert.ok(waitText.includes('Combined: wait_and_inspect ok=true'))
        assert.ok(waitText.includes(CLICKED_TEXT))

        const capabilitiesText = await callTool('browser_capabilities')
        assert.ok(capabilitiesText.includes('browser.capabilities'))
        assert.ok(capabilitiesText.includes('wkwebview'))

        const p1InspectJson = parseToolJson(waitText)
        const selectNode = findNode(
          p1InspectJson.inspect,
          node => node.role === 'combobox' && node.name === 'Agent kind',
          'MCP Agent kind select'
        )
        const checkboxNode = findNode(
          p1InspectJson.inspect,
          node => node.role === 'checkbox' && node.name.includes('Confirm'),
          'MCP confirm checkbox'
        )
        const hoverNode = findNode(
          p1InspectJson.inspect,
          node => node.role === 'button' && node.name === 'Hover target',
          'MCP hover button'
        )

        const selectText = await callTool('browser_select_option', {
          ref: selectNode.ref,
          values: ['finance'],
          timeoutMs: 5_000,
        })
        const selectJson = parseToolJson(selectText)
        assert.equal(selectJson.action, 'select')
        assert.equal(selectJson.ok, true)

        const checkedText = await callTool('browser_set_checked', {
          ref: checkboxNode.ref,
          checked: true,
          timeoutMs: 5_000,
        })
        const checkedJson = parseToolJson(checkedText)
        assert.equal(checkedJson.action, 'setChecked')
        assert.equal(checkedJson.ok, true)

        const hoverText = await callTool('browser_hover', {
          ref: hoverNode.ref,
          timeoutMs: 5_000,
        })
        const hoverJson = parseToolJson(hoverText)
        assert.equal(hoverJson.action, 'hover')
        assert.equal(hoverJson.ok, true)

        // Verify browser_batch mid-batch failure stops and preserves completed steps.
        const partialBatchText = await callTool(
          'browser_batch',
          {
            steps: [
              { action: 'fill', ref: mcpInputNode.ref, text: 'Partial Step' },
              { action: 'click', selector: '#nonexistent-batch-target', waitForTargetMs: 0 },
              { action: 'click', ref: mcpButtonNode.ref },
            ],
            includeJson: true,
            timeoutMs: 8_000,
          },
          true
        )
        const partialBatchJson = parseToolJson(partialBatchText)
        assert.equal(partialBatchJson.ok, false)
        assert.equal(partialBatchJson.completedSteps, 1)
        assert.equal(partialBatchJson.totalSteps, 3)
        assert.equal(partialBatchJson.steps.length, 2)
        assert.equal(partialBatchJson.steps[0].ok, true)
        assert.equal(partialBatchJson.steps[1].ok, false)
        const partialStateText = await callTool('browser_inspect', {
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          timeoutMs: 5_000,
        })
        assert.ok(partialStateText.includes('filled: Partial Step'), partialStateText)
        assert.ok(!partialStateText.includes('clicked: Partial Step'), partialStateText)

        // Benchmark real sequential MCP calls vs a single browser_batch round-trip from identical form state.
        const resetBenchmarkForm = async () => {
          await callTool('browser_batch', {
            steps: [
              { action: 'fill', selector: '#agent-name', text: 'Baseline' },
              { action: 'select', selector: '#agent-kind', values: ['general'] },
              { action: 'setChecked', selector: '#agent-confirm', checked: false },
            ],
            inspectAfter: false,
            autoSettle: false,
            timeoutMs: 5_000,
          })
        }

        await resetBenchmarkForm()
        const sequentialStartedAt = performance.now()
        await callTool('browser_fill', {
          selector: '#agent-name',
          text: 'Batch Omega',
          timeoutMs: 5_000,
        })
        await callTool('browser_select_option', {
          selector: '#agent-kind',
          values: ['finance'],
          timeoutMs: 5_000,
        })
        await callTool('browser_set_checked', {
          selector: '#agent-confirm',
          checked: true,
          timeoutMs: 5_000,
        })
        await callTool('browser_hover', {
          selector: '#agent-hover',
          timeoutMs: 5_000,
        })
        await callTool('browser_inspect', {
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          timeoutMs: 5_000,
        })
        const sequentialMs = Math.round(performance.now() - sequentialStartedAt)

        await resetBenchmarkForm()
        const batchStartedAt = performance.now()
        const batchText = await callTool('browser_batch', {
          steps: [
            { action: 'fill', selector: '#agent-name', text: 'Batch Omega' },
            { action: 'select', selector: '#agent-kind', values: ['finance'] },
            { action: 'setChecked', selector: '#agent-confirm', checked: true },
            { action: 'hover', selector: '#agent-hover' },
          ],
          inspectAfter: true,
          autoSettle: false,
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          includeJson: true,
          timeoutMs: 8_000,
        })
        const batchMs = Math.round(performance.now() - batchStartedAt)
        assert.ok(batchText.includes('Batch: ok=true completed=4/4'), batchText)
        assert.ok(batchText.includes('Inspect:\n'), batchText)
        assert.ok(batchText.includes(HOVER_TEXT), batchText)
        const batchJson = parseToolJson(batchText)
        assert.equal(batchJson.ok, true)
        assert.equal(batchJson.completedSteps, 4)
        assert.equal(batchJson.totalSteps, 4)
        assert.equal(typeof batchJson.inspect?.textPreview, 'string')
        const batchInputNode = findNode(
          batchJson.inspect,
          node => node.role === 'textbox' && node.name === 'Agent name',
          'Batch Agent name textbox'
        )
        const batchSelectNode = findNode(
          batchJson.inspect,
          node => node.role === 'combobox' && node.name === 'Agent kind',
          'Batch Agent kind select'
        )
        const batchCheckboxNode = findNode(
          batchJson.inspect,
          node => node.role === 'checkbox' && node.name.includes('Confirm'),
          'Batch confirm checkbox'
        )
        assert.equal(batchInputNode.value, 'Batch Omega')
        assert.equal(batchSelectNode.value, 'finance')
        assert.equal(batchCheckboxNode.states?.includes('checked'), true)
        console.log('[desktop-e2e] browser_batch benchmark', {
          sequentialMs,
          batchMs,
          bridgeElapsedMs: batchJson.elapsedMs,
        })

        // Verify dynamic semantic targeting (role+name retry) and autoSettle before inspectAfter.
        const semanticBatchText = await callTool('browser_batch', {
          steps: [
            { action: 'click', role: 'button', name: 'Open language menu' },
            { action: 'click', role: 'menuitemcheckbox', name: 'English' },
          ],
          inspectAfter: true,
          inspectOptions: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
          includeJson: true,
          timeoutMs: 8_000,
        })
        const semanticBatchJson = parseToolJson(semanticBatchText)
        assert.equal(semanticBatchJson.ok, true, semanticBatchText)
        assert.equal(semanticBatchJson.completedSteps, 2)
        assert.ok(
          semanticBatchText.includes('language-applied: English (US)'),
          `Auto-settle did not observe async language update:\n${semanticBatchText}`
        )

        // Ambiguous visible semantic targets must fail explicitly rather than clicking an arbitrary control.
        const ambiguousSemanticText = await callTool(
          'browser_click',
          {
            role: 'button',
            name: 'Duplicate action',
            includeJson: true,
            timeoutMs: 5_000,
          },
          true
        )
        const ambiguousSemanticJson = parseToolJson(ambiguousSemanticText)
        assert.equal(ambiguousSemanticJson.ok, false)
        assert.equal(ambiguousSemanticJson.error?.code, 'ambiguous_target')
        const duplicateClicksText = await callTool('browser_evaluate', {
          expression: `({
            a: document.querySelector('#dup-action-a').getAttribute('data-clicks'),
            b: document.querySelector('#dup-action-b').getAttribute('data-clicks')
          })`,
        })
        const duplicateClicksJson = parseToolJson(duplicateClicksText)
        assert.equal(duplicateClicksJson.ok, true, duplicateClicksText)
        assert.deepEqual(duplicateClicksJson.value, { a: '0', b: '0' })

        const p2Text = await callTool('browser_native_input_probe', { kind: 'click' })
        const p2Json = parseToolJson(p2Text)
        assert.equal(p2Json.kind, 'browser.nativeInputProbe')
        assert.equal(p2Json.error?.code, 'requires_trusted_input')
        const profileEvidence = await verifyScopedBrowserTab(
          callTool,
          fixtureUrl,
          control,
          downloadsPath,
          electronUserDataDirectory,
          uiTimeoutMs
        )
        await verifyBrowserDialogEvents(callTool, control, fixtureUrl, uiTimeoutMs)

        return {
          openText,
          fillText,
          clickText,
          waitText,
          capabilitiesText,
          selectText,
          checkedText,
          hoverText,
          p2Text,
          profileEvidence,
        }
      })

      // The dynamic menu leaves the page scrolled away from the form.
      const restoredForm = await bridgeCall({
        action: 'scrollIntoView',
        selector: '#agent-name',
        timeoutMs: 5_000,
      })
      assert.equal(restoredForm.ok, true, JSON.stringify(restoredForm))
      const initialInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      assert.equal(initialInspect.kind, 'browser.inspect')
      assert.ok(initialInspect.inspectText.includes(HOVER_TEXT))
      const inputNode = findNode(
        initialInspect,
        node => node.role === 'textbox' && node.name === 'Agent name',
        'Agent name textbox'
      )
      const buttonNode = findNode(
        initialInspect,
        node => node.role === 'button' && node.name === 'Run agent form',
        'Run button'
      )
      const deleteNode = findNode(
        initialInspect,
        node => node.role === 'button' && node.name === 'Delete agent record',
        'Delete button'
      )
      const fillResult = await bridgeCall({
        action: 'fill',
        ref: inputNode.ref,
        text: 'Gamma Delta',
        timeoutMs: 5_000,
      })
      assert.equal(fillResult.ok, true, `Fill failed: ${JSON.stringify(fillResult)}`)
      assert.equal(fillResult.effect.valueChanged, true)

      const afterFillInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      assert.ok(afterFillInspect.inspectText.includes(DIRECT_FILLED_TEXT))

      const cursorEvidence = await verifyEmbeddedBrowserClickCursor(
        control,
        bridgeCall,
        browserLabel,
        buttonNode.ref,
        uiTimeoutMs
      )
      await writeFile(
        join(resultDir, 'embedded-browser-click-cursor.json'),
        JSON.stringify(cursorEvidence, null, 2)
      )
      const finalInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      assert.ok(finalInspect.inspectText.includes(DIRECT_CLICKED_TEXT))

      const pendingDelete = await beginBrowserApproval(
        control,
        () => bridgeCall({ action: 'click', ref: deleteNode.ref, timeoutMs: 5_000 }),
        BROWSER_AGENT_APPROVE_SELECTOR,
        uiTimeoutMs
      )
      const deleteApprovalId = await control.command(
        'getAttribute',
        BROWSER_AGENT_APPROVE_SELECTOR,
        { value: 'data-approval-id' }
      )
      assert.ok(deleteApprovalId)
      await control.command('click', BROWSER_AGENT_APPROVE_SELECTOR)
      const approvalResolutionStartedAt = Date.now()
      let approvalButtonCount = 1
      while (Date.now() - approvalResolutionStartedAt < uiTimeoutMs) {
        approvalButtonCount = Number(
          await control.command('getElementCount', BROWSER_AGENT_APPROVE_SELECTOR)
        )
        if (approvalButtonCount === 0) break
        await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
      }
      assert.equal(
        approvalButtonCount,
        0,
        'Browser approval remained pending after the user approved it'
      )

      const approvedDeleteResult = await pendingDelete.result()
      assert.equal(
        approvedDeleteResult.ok,
        true,
        `Approved delete click failed: ${JSON.stringify(approvedDeleteResult)}`
      )

      const afterDeleteInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      assert.ok(afterDeleteInspect.inspectText.includes(DIRECT_DELETED_TEXT))
      const currentScrollBoxNode = findNode(
        afterDeleteInspect,
        node => node.role === 'region' && node.name === 'Scrollable results',
        'Current scrollable results region'
      )

      const waitResult = await bridgeCall({
        action: 'waitFor',
        options: { condition: { waitUntil: 'pageStable' }, quietMs: 100 },
        timeoutMs: 5_000,
      })
      assert.equal(waitResult.kind, 'browser.wait')
      assert.equal(waitResult.ok, true)

      const scrollResult = await bridgeCall({
        action: 'scroll',
        ref: currentScrollBoxNode.ref,
        options: { direction: 'down', amount: 500 },
        timeoutMs: 5_000,
      })
      assert.equal(scrollResult.ok, true, `Scroll failed: ${JSON.stringify(scrollResult)}`)

      const afterScrollInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      findReadonlyNode(afterScrollInspect, node => node.name === SCROLLED_TEXT, 'Scroll marker')

      const capabilities = await bridgeCall({
        action: 'capabilities',
      })
      assert.equal(capabilities.kind, 'browser.capabilities')
      assert.deepEqual(capabilities.actions.trustedNativeInput, [
        'move',
        'click',
        'doubleClick',
        'drag',
      ])

      let screenshotResult
      if (process.platform === 'darwin') {
        assert.equal(capabilities.screenshot.viewport, true)
        screenshotResult = await bridgeCall({ action: 'screenshot' })
        assert.equal(screenshotResult.kind, 'browser.screenshot')
        assert.equal(screenshotResult.format, 'png')
        assert.ok(screenshotResult.screenshotId)
        assert.ok(screenshotResult.path.endsWith('.png'))
      } else {
        assert.equal(capabilities.screenshot.viewport, false)
        const screenshotResponse = await callBridgeResponse(
          bridgeIdentity,
          {
            action: 'screenshot',
          },
          browserLabel
        )
        assert.equal(screenshotResponse.ok, false)
        assert.equal(
          screenshotResponse.error,
          'Embedded browser screenshots are currently supported on macOS only'
        )
        screenshotResult = screenshotResponse
      }

      await withBrowserMcp(mcpIdentity, browserLabel, async callTool => {
        await verifyEditorApprovalPersistence(
          bridgeCall,
          control,
          browserLabel,
          uiTimeoutMs,
          async request =>
            parseToolJson(
              await callTool('browser_fill', {
                selector: request.selector,
                text: request.text,
              })
            )
        )
        await verifyWaitTimeoutWithoutApproval(bridgeCall, control, uiTimeoutMs)
        await verifyBrowserFullControl(
          control,
          bridgeCall,
          async request => parseToolJson(await callTool('browser_fill', request)),
          browserLabel,
          uiTimeoutMs
        )

        // Inspection and execution must agree on controls within transparent ancestors.
        const visibilityOpen = parseToolJson(
          await callTool('browser_open_and_inspect', {
            url: `${control.url}${VISIBILITY_FIXTURE_PATH}`,
            inspectOptions: { interactiveOnly: true },
          })
        )
        assert.equal(visibilityOpen.ok, true)
        assert.equal(visibilityOpen.inspect.frames.length, 2, 'Hidden frames were traversed')
        assert.ok(visibilityOpen.inspect.frames.every(frame => frame.accessible))
        const hiddenNames = [
          'Hidden first match',
          'Hidden ancestor field',
          'Hidden shadow field',
          'Hidden frame field',
          'Hidden slotted field',
          'Hidden adopted field',
          'Hidden adopted shadow field',
        ]
        assert.ok(
          !visibilityOpen.inspect.nodes.some(node => hiddenNames.includes(node.name)),
          'Inspection advertised a transparent descendant as actionable'
        )
        const hiddenTextWait = parseToolJson(
          await callTool(
            'browser_wait_for',
            {
              condition: {
                textVisible: 'Browser ready text',
                expression: 'document.readyState === "complete"',
              },
              timeoutMs: 2_000,
            },
            true
          )
        )
        assert.equal(hiddenTextWait.error?.code, 'wait_timeout')
        assert.equal(hiddenTextWait.condition?.expressionMatched, true)
        for (const textVisible of [
          'Scaled zero-layout text',
          'Zero-font text',
          'Contents rendered text',
          'Overflow rendered text',
          'Formatted match',
          'SStail',
          'İstanbul',
          'Hidden formatted',
        ]) {
          const hidden =
            textVisible === 'Scaled zero-layout text' ||
            textVisible === 'Zero-font text' ||
            textVisible === 'Hidden formatted'
          const waited = parseToolJson(
            await callTool(
              'browser_wait_for',
              {
                condition: { textVisible, expression: 'document.readyState === "complete"' },
                timeoutMs: 2_000,
              },
              hidden
            )
          )
          assert.equal(waited.condition?.expressionMatched, true, textVisible)
          assert.equal(waited.ok, !hidden, textVisible)
          if (hidden) assert.equal(waited.error?.code, 'wait_timeout', textVisible)
        }
        const visibleNames = [
          'Visible field',
          'Visible shadow field',
          'Visible frame field',
          'Visible adopted field',
          'Visible popover field',
          'Visible shadow popover field',
        ]
        const steps = visibleNames.map(name => ({
          action: 'fill',
          ref: findNode(visibilityOpen.inspect, node => node.name === name, name).ref,
          text: 'Updated',
        }))
        steps.push({ action: 'fill', selector: '.visibility-match', text: 'Matched visible' })
        const visibleBatch = parseToolJson(
          await callTool('browser_batch', {
            steps,
            inspectAfter: true,
          })
        )
        assert.equal(visibleBatch.ok, true, JSON.stringify(visibleBatch))
        assert.equal(visibleBatch.completedSteps, steps.length)
        for (const name of visibleNames) {
          assert.equal(
            findNode(visibleBatch.inspect, node => node.name === name, name).value,
            name === 'Visible field' ? 'Matched visible' : 'Updated'
          )
        }
        for (const name of hiddenNames) {
          const hiddenFill = parseToolJson(
            await callTool(
              'browser_fill',
              { role: 'textbox', name, exact: true, text: 'Unexpected' },
              true
            )
          )
          assert.equal(hiddenFill.error?.code, 'element_not_visible', name)
          assert.ok(
            hiddenFill.error?.message.includes('ancestor <div> has near-zero opacity'),
            name
          )
        }
        const zeroFrameFill = parseToolJson(
          await callTool(
            'browser_fill',
            { role: 'textbox', name: 'Zero-size frame field', exact: true, text: 'Unexpected' },
            true
          )
        )
        assert.equal(zeroFrameFill.error?.code, 'element_not_visible')
        assert.ok(zeroFrameFill.error?.message.includes('ancestor <iframe> has no layout bounds'))
        const visibleWait = parseToolJson(
          await callTool('browser_wait_for', {
            condition: {
              selectorVisible: '.visibility-match',
              textVisible: 'Browser ready text',
              expression:
                'document.readyState === "complete" && document.body.getAttribute("data-adopted-realm") === "foreign"',
            },
            timeoutMs: 2_000,
          })
        )
        assert.equal(visibleWait.ok, true)
        assert.equal(visibleWait.condition?.expressionMatched, true)
        const topLayerWait = parseToolJson(
          await callTool('browser_wait_for', {
            condition: {
              selectorVisible: '#visible-popover-field',
              textVisible: 'Top layer ready text',
              expression: 'document.querySelector(":popover-open")?.id === "visible-popover"',
            },
            timeoutMs: 2_000,
          })
        )
        assert.equal(topLayerWait.ok, true)
        assert.equal(topLayerWait.condition?.expressionMatched, true)
        const hiddenWait = parseToolJson(
          await callTool(
            'browser_wait_for',
            {
              condition: {
                selectorVisible: '#hidden-field, #hidden-adopted, #hidden-slotted',
                expression: 'document.readyState === "complete"',
              },
              timeoutMs: 500,
            },
            true
          )
        )
        assert.equal(hiddenWait.error?.code, 'wait_timeout')
        assert.equal(hiddenWait.condition?.expressionMatched, true)
        const renderedVisibilityState = await callTool('browser_inspect')
        assert.ok(renderedVisibilityState.includes('visible field: Matched visible'))
        const hiddenEdits = await bridgeCall({
          action: 'evaluate',
          expression: 'document.body.getAttribute("data-hidden-edits")',
        })
        assert.equal(hiddenEdits.value, '0')
      })

      // file:// local file support: the UI opens local previews while the bridge renders them,
      // an un-previewable local file surfaces a notice instead of downloading.
      const localHtmlPath = join(resultDir, 'local-file-fixture.html')
      await writeFile(localHtmlPath, localFixtureHtml(), 'utf8')
      await openLocalFileViaAddressBar(
        control,
        bridgeCall,
        pathToFileURL(localHtmlPath).href,
        uiTimeoutMs
      )
      const localFileWaitResult = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: LOCAL_FILE_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(localFileWaitResult.kind, 'browser.wait')
      assert.equal(localFileWaitResult.ok, true)
      const localFileInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 40 },
        timeoutMs: 5_000,
      })
      assert.ok(
        localFileInspect.inspectText.includes(LOCAL_FILE_TEXT),
        `file:// page was not rendered: ${localFileInspect.inspectText}`
      )

      const localMarkdownPath = join(resultDir, 'local-markdown-fixture.md')
      await writeFile(localMarkdownPath, `# ${LOCAL_MARKDOWN_TEXT}\n`, 'utf8')
      await openLocalFileViaAddressBar(
        control,
        bridgeCall,
        pathToFileURL(localMarkdownPath).href,
        uiTimeoutMs
      )
      const localMarkdownWaitResult = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: LOCAL_MARKDOWN_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(localMarkdownWaitResult.kind, 'browser.wait')
      assert.equal(localMarkdownWaitResult.ok, true)
      const localMarkdownInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 40 },
        timeoutMs: 5_000,
      })
      assert.ok(
        localMarkdownInspect.inspectText.includes(LOCAL_MARKDOWN_TEXT),
        `markdown file was not rendered: ${localMarkdownInspect.inspectText}`
      )

      const localPlainTextPath = join(resultDir, 'local-plain-text-fixture')
      await writeFile(localPlainTextPath, `${LOCAL_PLAINTEXT_TEXT}\n第二行`, 'utf8')
      await openLocalFileViaAddressBar(
        control,
        bridgeCall,
        pathToFileURL(localPlainTextPath).href,
        uiTimeoutMs
      )
      const localPlainTextWaitResult = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: LOCAL_PLAINTEXT_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(localPlainTextWaitResult.kind, 'browser.wait')
      assert.equal(localPlainTextWaitResult.ok, true)
      const localPlainTextInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 40 },
        timeoutMs: 5_000,
      })
      assert.ok(
        localPlainTextInspect.inspectText.includes(LOCAL_PLAINTEXT_TEXT),
        `plain text file was not rendered: ${localPlainTextInspect.inspectText}`
      )

      const localDirectoryPath = join(resultDir, 'local-directory-fixture')
      const nestedDirectoryPath = join(localDirectoryPath, 'nested')
      await mkdir(nestedDirectoryPath, { recursive: true })
      await writeFile(join(localDirectoryPath, LOCAL_DIRECTORY_TEXT), 'directory fixture', 'utf8')
      await writeFile(join(nestedDirectoryPath, 'nested-entry.txt'), 'nested fixture', 'utf8')
      await openLocalFileViaAddressBar(
        control,
        bridgeCall,
        pathToFileURL(localDirectoryPath).href,
        uiTimeoutMs
      )
      const localDirectoryWaitResult = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: LOCAL_DIRECTORY_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(localDirectoryWaitResult.kind, 'browser.wait')
      assert.equal(localDirectoryWaitResult.ok, true)
      const localDirectoryInspect = await bridgeCall({
        action: 'inspect',
        options: { interactiveOnly: false, includeTextBlocks: true, maxNodes: 80 },
        timeoutMs: 5_000,
      })
      assert.ok(
        localDirectoryInspect.inspectText.includes('Index of') &&
          localDirectoryInspect.inspectText.includes('nested/') &&
          localDirectoryInspect.inspectText.includes(LOCAL_DIRECTORY_TEXT),
        `file:// directory was not rendered: ${localDirectoryInspect.inspectText}`
      )

      const nestedDirectoryUrl = `${pathToFileURL(nestedDirectoryPath).href}/`
      // The guest document can be ready while the desktop renderer is still
      // processing navigation events. The bridge click needs its cursor reply.
      await control.command('waitForDesktopHostEvents', 'body', { timeoutMs: uiTimeoutMs })
      const nestedNavigation = await bridgeCall({
        action: 'click',
        selector: `a[href="${nestedDirectoryUrl}"]`,
        timeoutMs: 5_000,
      })
      assert.equal(nestedNavigation.ok, true, 'Clicking nested/ did not succeed')
      const nestedDirectoryWait = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: 'nested-entry.txt' } },
        timeoutMs: 5_000,
      })
      assert.equal(nestedDirectoryWait.ok, true, 'Nested directory did not open')
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        nestedDirectoryUrl,
        uiTimeoutMs,
        'The browser address did not update to the nested directory'
      )

      await control.command('waitForDesktopHostEvents', 'body', { timeoutMs: uiTimeoutMs })
      const parentNavigation = await bridgeCall({
        action: 'click',
        selector: `a[href="${pathToFileURL(localDirectoryPath).href}/"]`,
        timeoutMs: 5_000,
      })
      assert.equal(parentNavigation.ok, true, 'Clicking the parent directory link failed')
      const parentDirectoryWait = await bridgeCall({
        action: 'waitFor',
        options: { condition: { textVisible: LOCAL_DIRECTORY_TEXT } },
        timeoutMs: 5_000,
      })
      assert.equal(parentDirectoryWait.ok, true, 'Parent directory did not reopen')
      await waitForControlValue(
        control,
        BROWSER_INPUT_SELECTOR,
        `${pathToFileURL(localDirectoryPath).href}/`,
        uiTimeoutMs,
        'The browser address did not return to the parent directory'
      )

      const localZipPath = join(resultDir, 'local-file-fixture.zip')
      const zipBytes = Buffer.alloc(1024)
      zipBytes.set([0x50, 0x4b, 0x03, 0x04])
      await writeFile(localZipPath, zipBytes)
      const localZipUrl = pathToFileURL(localZipPath).href
      await control.command('submit', BROWSER_INPUT_SELECTOR, { value: localZipUrl })
      await control.command('waitFor', TRANSIENT_NOTICE_SELECTOR, {
        text: LOCAL_TOAST_TEXT,
        timeoutMs: uiTimeoutMs,
      })

      await verifyTaskSwitchDuringClick()
      await verifyChromeFocus()
      await verifyBrowserPasswords({ control, bridgeCall, resume: BROWSER_AGENT_RESUME_SELECTOR })
      await verifyBrowserAnnotationWorkflow({
        control,
        bridgeCall,
        activeWorkbenchSelector: ACTIVE_WORKBENCH_SELECTOR,
        annotationFixtureUrl: control.url + ANNOTATION_FIXTURE_PATH,
        resultDir,
        uiTimeoutMs,
      })
      await verifyBrowserDownloadPolicy({
        bridgeCall,
        restartBrowser,
        control,
        downloadsPath,
        electronUserDataDirectory,
        resultDir,
        uiTimeoutMs,
        extensionKey: mcpResult.profileEvidence?.extensionKey,
      })
      await withBrowserMcp(bridgeIdentity, browserLabel, async callTool => {
        const run = async (name, args, error = false) =>
          parseToolJson(await callTool(name, args, error))
        await verifyAgentDownloadPolicy({ run, control, downloadsPath, resultDir, uiTimeoutMs })
      })

      await writeFile(
        join(resultDir, 'embedded-browser-agent-result.json'),
        `${JSON.stringify(
          {
            bridgeUrl: bridgeIdentity.baseUrl,
            mcpResult,
            initialInspectId: initialInspect.inspectId,
            inputRef: inputNode.ref,
            buttonRef: buttonNode.ref,
            deleteRef: deleteNode.ref,
            fillEffect: fillResult.effect,
            clickEffect: cursorEvidence.clickResult.effect,
            approvalId: deleteApprovalId,
            deleteEffect: approvedDeleteResult.effect,
            waitReason: waitResult.reason,
            screenshot: screenshotResult,
            capabilities: capabilities.p2,
            localFileInspectId: localFileInspect.inspectId,
            localFileUrl: pathToFileURL(localHtmlPath).href,
            finalText: afterDeleteInspect.inspectText,
          },
          null,
          2
        )}\n`,
        'utf8'
      )
      await verifyBrowserHistoryResume(control, resultDir, workspacePath, uiTimeoutMs)
    },
  }
}
