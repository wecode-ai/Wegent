const timeoutPath = '/e2e-chatgpt-timeout/backend-api/'

export function chatGptTimeoutUrl(modelServerUrl) {
  return new URL(timeoutPath, modelServerUrl).href
}

export function holdChatGptRequest(request, url) {
  if (!url.pathname.startsWith(timeoutPath)) return false
  // Leave the response pending so Codex observes its own deadline or cancellation.
  request.resume()
  return true
}
