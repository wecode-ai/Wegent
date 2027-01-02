expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
[ -z "${WEGENT_ACP_TEST_PARENT_ONLY+x}" ] || exit 12
[ "$WEGENT_ACP_TEST_EXPLICIT" = "enabled" ] || exit 13
if [ "$1" = "fork" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"fork":{}}}}}'
    expect '"method":"session/fork"'
    case "$line" in *'"sessionId":"saved"'*) ;; *) exit 15 ;; esac
    printf '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"%s"}}\n' "$FORK_SESSION"
    exit 0
elif [ "$1" = "resume" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{}},"mcpCapabilities":{"http":true}}}}'
    expect '"method":"session/resume"'
elif [ "$1" = "live" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false,"mcpCapabilities":{"http":true}}}}'
elif [ "$1" = "close" ] || [ "$1" = "stuck-close" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{},"close":{}}}}}'
    expect '"method":"session/new"'
    echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"saved"}}'
    expect '"method":"session/prompt"'
    echo '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}'
    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"usage_update","used":99}}}'
    expect '"method":"session/close"'
    case "$line" in *'"sessionId":"saved"'*) ;; *) exit 15 ;; esac
    if [ "$1" = "stuck-close" ]; then
        IFS= read -r line
        exit 0
    fi
    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"saved","update":{"sessionUpdate":"usage_update","used":35}}}'
    echo '{"jsonrpc":"2.0","id":3,"result":{}}'
    exit 0
else
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}'
    if [ "$1" = "load" ]; then
        expect '"method":"session/load"'
    fi
fi
if [ "$1" = "resume" ] || [ "$1" = "load" ]; then
    case "$line" in *'"sessionId":"saved"'*) ;; *) exit 15 ;; esac
    if [ "$WEGENT_ACP_TEST_MCP" = "resume" ]; then
        for field in '"mcpServers":[{' '"type":"http"' '"name":"wework_space"' \
            '"url":"http://127.0.0.1/execution/mcp"' '"name":"Authorization"' '"value":"Bearer scope"'; do
            case "$line" in *"$field"*) ;; *) exit 16 ;; esac
        done
    elif [ "$WEGENT_ACP_TEST_MCP" = "load" ]; then
        for field in '"mcpServers":[{' '"command":"/test/executor"' '"name":"wework_space"' \
            '"args":["space-mcp-server","--issue-execution"]' '"name":"SCOPE"' '"value":"scope"'; do
            case "$line" in *"$field"*) ;; *) exit 17 ;; esac
        done
    fi
    if [ "$WEGENT_ACP_TEST_SESSION_CHANGED" = "1" ]; then
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"different"}}'
    else
        echo '{"jsonrpc":"2.0","id":1,"result":{}}'
    fi
    exit 0
fi
expect '"method":"session/new"'
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"saved","config_options":[{"type":"select","id":"model","current_value":"default","options":[{"value":"default"},{"group":"g","options":[{"value":"alternate"}]}]}]}}'
expect '"method":"session/set_config_option"'
echo '{"jsonrpc":"2.0","id":2,"result":{"config_options":[{"type":"select","id":"model","current_value":"alternate","options":[{"value":"default"},{"value":"alternate"}]}]}}'
expect '"method":"session/prompt"'
echo '{"jsonrpc":"2.0","id":"host","method":"fs/read_text_file","params":{"sessionId":"saved","path":"private"}}'
expect '"code":-32601'
echo '{"jsonrpc":"2.0","id":"foreign-form","method":"elicitation/create","params":{"sessionId":"other","requestedSchema":{"properties":{}}}}'
expect '"code":-32602'
echo '{"jsonrpc":"2.0","id":"form","method":"elicitation/create","params":{"sessionId":"saved","mode":"form","requestedSchema":{"properties":{"color":{"type":"string"}}}}}'
expect '"content":{"color":"blue"}'
echo '{"jsonrpc":"2.0","id":"cross-session","method":"session/request_permission","params":{"sessionId":"other","toolCall":{},"options":[]}}'
expect '"code":-32602'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"saved","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hi"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"saved","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"review","description":"Review changes"}]}}}'
echo '{"jsonrpc":"2.0","id":"tool","method":"session/request_permission","params":{"sessionId":"saved","toolCall":{"toolCallId":"call"},"options":[{"optionId":"forever","name":"Always","kind":"allow_always"},{"optionId":"once","name":"Once","kind":"allow_once"}]}}'
if [ "$1" = "cancel" ]; then
    expect '"method":"session/cancel"'
    expect '"outcome":"cancelled"'
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
else
    expect '"optionId":"once"'
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
fi
