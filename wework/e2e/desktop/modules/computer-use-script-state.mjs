import assert from 'node:assert/strict'
import { withExecutorMcp } from './connector-mcp-client.mjs'

/** A second transport must see its own prompt, checked by the following app-access scenario. */
export async function verifyComputerUseConversation(
  control,
  executorBinary,
  recordPath,
  target,
  timeoutMs
) {
  const button = '[data-testid="computer-use-app-session"]'
  await control.command('focusMainWindow', 'body')
  await withExecutorMcp(
    {
      binary: executorBinary,
      args: ['computer-use-mcp-server', recordPath],
      environment: process.env,
      serverName: 'wegent-computer-use',
      timeoutMs,
    },
    async ({ request }) => {
      const observe = () =>
        request('tools/call', {
          name: 'verify_state',
          arguments: { ...target, expect: [{ window: { exists: true } }] },
        })
      const confirm = async () => {
        await control.command('waitFor', button, { visible: true, enabled: true, timeoutMs })
        await control.command('nativePress', button, { key: 'Enter' })
      }
      const [first] = await Promise.all([observe(), confirm()])
      assert.equal(first.structuredContent?.exists, true)
      await control.command('waitFor', button, { visible: false, timeoutMs })
      assert.equal((await observe()).structuredContent?.exists, true)
      // A conversation grant must not turn an ordinary window into an Open sheet.
      if (process.platform === 'darwin') {
        const read = await request('tools/call', {
          name: 'get_window_state',
          arguments: {
            ...target,
            tree_format: 'elements',
            include_screenshot: false,
            max_depth: 2,
          },
        })
        assert.equal(read.isError, false)
        const deny = async () => {
          const prompt = '[data-testid="computer-use-app-prompt"]'
          await control.command('waitFor', prompt, { visible: true, text: 'press_key', timeoutMs })
          await control.command('nativePress', '[data-testid="computer-use-app-deny"]', {
            key: 'Enter',
          })
          await control.command('waitFor', prompt, { visible: false, timeoutMs })
        }
        await Promise.all([
          assert.rejects(
            request('tools/call', {
              name: 'press_key',
              arguments: {
                ...target,
                key: 'g',
                modifiers: ['cmd', 'shift'],
                delivery_mode: 'background',
              },
            }),
            /Executor MCP JSON-RPC request failed/
          ),
          deny(),
        ])
      }
    }
  )
}

/** Exercise the real Executor, host bridge, and sandbox over separate MCP calls. */
export async function verifyComputerUseScriptState({
  executorBinary,
  recordPath,
  target,
  timeoutMs,
}) {
  const { pid, window_id: windowId } = target
  const withMcp = verify =>
    withExecutorMcp(
      {
        binary: executorBinary,
        args: ['computer-use-mcp-server', recordPath],
        environment: process.env,
        serverName: 'wegent-computer-use',
        timeoutMs,
      },
      verify
    )
  const run = async (request, script, stateMode) => {
    const reply = await request('tools/call', {
      name: 'run_script',
      arguments: { script, state_mode: stateMode },
    })
    assert.equal(reply.isError, false, JSON.stringify(reply.content))
    assert.equal(reply.structuredContent?.ok, true)
    assert.deepEqual(
      reply.content,
      [],
      'The script report should be returned only as structured JSON'
    )
    return reply.structuredContent.value
  }

  await withMcp(async ({ request }) => {
    const catalog = await request('tools/list')
    const script = catalog.tools.find(tool => tool.name === 'run_script')
    assert.deepEqual(script?.inputSchema.properties.state_mode.enum, ['reuse', 'reset'])
    // A transient window can share the host PID and precede the workbench in z-order.
    const discovered = await run(
      request,
      `const result = await cua.listWindows({pid:${pid}});
       const windows = Array.isArray(result) ? result : result.windows;
       const window = windows.find(candidate => candidate.pid === ${pid} &&
         candidate.window_id === ${windowId} && candidate.bounds.height > 100);
       if (!window) return null;
       state.target = {pid:window.pid, windowId:window.window_id};
       return state.target;`,
      'reset'
    )
    assert.deepEqual(
      discovered,
      { pid, windowId },
      'The script did not discover the workbench window'
    )
    assert.equal(
      await run(
        request,
        'const app = await cua.getApp(state.target); const screen = await app.getState({include_screenshot:false}); return screen.pid;',
        'reuse'
      ),
      pid
    )
    await withMcp(async ({ request: otherRequest }) => {
      assert.equal(await run(otherRequest, 'return Object.keys(state).length;', 'reuse'), 0)
    })
    assert.equal(await run(request, 'return Object.keys(state).length;', 'reset'), 0)
  })
}
