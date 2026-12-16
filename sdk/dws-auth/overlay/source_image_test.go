// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/DingTalk-Real-AI/dingtalk-workspace-cli/pkg/edition"
)

func sourceImageTestArguments() []string {
	return []string{downloadSourceImage, "chat", "message", "download-media", "--type", "mediaId",
		"--resource-id", "resource-fixture", "--message-id", "message-fixture",
		"--open-conversation-id", "conversation-fixture", "--format", "json"}
}

func TestSourceImageArgumentsExcludeUnscopedSwitches(t *testing.T) {
	args := sourceImageTestArguments()
	if !allowed(args) {
		t.Fatal("exact native image command rejected")
	}
	for _, extra := range [][]string{
		{"--output=/outside"}, {"--output", "/outside"}, {"-o/tmp/out"}, {"--token=override"},
		{"--profile=foreign"}, {"--resource-id=other"}, {"--dry-run"}, {"--help"}, {"--", "write"},
	} {
		if allowed(append(slices.Clone(args), extra...)) {
			t.Fatalf("accepted unscoped arguments %q", extra)
		}
	}
	fallback := append(slices.Clone(args[1:]), "--output=/outside")
	if allowed(fallback) {
		t.Fatal("ordinary CLI accepted caller-provided output")
	}
	changedCommand := slices.Clone(args)
	changedCommand[3] = "send"
	if allowed(changedCommand) {
		t.Fatal("image operation accepted a different command")
	}
	flagAsValue := slices.Clone(args)
	flagAsValue[7] = "--output=/outside"
	if allowed(flagAsValue) {
		t.Fatal("image operation accepted a switch as an identifier")
	}
}

func TestSourceImageRunsUpstreamWithTheSuppliedAccount(t *testing.T) {
	var expected bytes.Buffer
	if err := png.Encode(&expected, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	var downloads atomic.Int32
	mediaServer := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		downloads.Add(1)
		if request.Header.Get("X-Fixture-Download") != "signed" || request.Header.Get("Authorization") != "" {
			t.Error("download did not use only its signed headers")
		}
		response.Write(expected.Bytes())
	}))
	defer mediaServer.Close()
	priorTransport := http.DefaultTransport
	http.DefaultTransport = mediaServer.Client().Transport
	defer func() { http.DefaultTransport = priorTransport }()

	t.Setenv("DWS_ALLOW_HTTP_ENDPOINTS", "1")
	t.Setenv("DWS_TRUSTED_DOMAINS", "127.0.0.1")
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		var rpc struct {
			ID     json.RawMessage
			Method string
			Params struct {
				Name      string
				Arguments map[string]string
			}
		}
		if json.NewDecoder(request.Body).Decode(&rpc) != nil {
			http.Error(response, "invalid RPC", 400)
			return
		}
		response.Header().Set("Content-Type", "application/json")
		var result any
		switch rpc.Method {
		case "initialize":
			result = map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]any{"name": "synthetic-provider", "version": "1"}}
		case "notifications/initialized":
			response.WriteHeader(202)
			return
		case "tools/call":
			calls.Add(1)
			if request.Header.Get("Authorization") != "Bearer synthetic-old-access" {
				t.Error("download did not use the supplied account token")
			}
			if rpc.Params.Name != "get_resource_download_url" || rpc.Params.Arguments["resourceId"] != "resource-fixture" || rpc.Params.Arguments["openMessageId"] != "message-fixture" || rpc.Params.Arguments["openConversationId"] != "conversation-fixture" {
				t.Errorf("download lost its message binding: %+v", rpc.Params)
			}
			info, _ := json.Marshal(map[string]any{
				"resourceUrl": mediaServer.URL + "/signed-image",
				"headers":     map[string]string{"X-Fixture-Download": "signed"},
			})
			result = map[string]any{"content": []any{map[string]any{"type": "text", "text": string(info)}}}
		default:
			t.Errorf("unexpected RPC method %q", rpc.Method)
			http.Error(response, "unexpected", 400)
			return
		}
		json.NewEncoder(response).Encode(map[string]any{"jsonrpc": "2.0", "id": rpc.ID, "result": result})
	}))
	defer server.Close()

	original := edition.Get()
	hooks := *original
	hooks.StaticServers = func() []edition.ServerInfo {
		servers := original.StaticServers()
		for index := range servers {
			servers[index].Endpoint = server.URL
		}
		return servers
	}
	edition.Override(&hooks)
	defer edition.Override(original)
	credential := fixture()
	delete(credential, "refresh_token")
	credential["expires_at"] = time.Now().Add(time.Hour).Unix()

	// Unlike the ordinary CLI capture, the native image response has its own size budget.
	output, err := capture(func() int {
		if err := run(context.Background(), credential, sourceImageTestArguments()); err != nil {
			return 1
		}
		return 0
	})
	if err != nil {
		t.Fatal("upstream image download failed")
	}
	var response struct {
		ImageBase64 []byte
	}
	decoder := json.NewDecoder(bytes.NewReader(output))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&response); err != nil || decoder.Decode(new(any)) != io.EOF || !bytes.Equal(response.ImageBase64, expected.Bytes()) {
		t.Fatal("adapter did not return only the image bytes")
	}
	if calls.Load() != 1 || downloads.Load() != 1 {
		t.Fatalf("MCP calls = %d, downloads = %d", calls.Load(), downloads.Load())
	}
}

func TestSourceImageRejectsOversizeAndCrossOriginDownload(t *testing.T) {
	var redirected atomic.Bool
	redirectTarget := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		redirected.Store(true)
	}))
	defer redirectTarget.Close()
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/redirect" {
			http.Redirect(response, request, redirectTarget.URL, http.StatusFound)
			return
		}
		response.WriteHeader(http.StatusOK)
		response.(http.Flusher).Flush()
		response.Write(bytes.Repeat([]byte{'x'}, maxSourceImageBytes+2))
	}))
	defer server.Close()
	original := http.DefaultTransport
	http.DefaultTransport = server.Client().Transport
	defer func() { http.DefaultTransport = original }()
	for _, endpoint := range []string{server.URL + "/large", server.URL + "/redirect"} {
		if err := downloadImageFile(context.Background(), endpoint, nil, filepath.Join(t.TempDir(), "image")); err == nil {
			t.Fatalf("accepted unsafe download %s", endpoint)
		}
	}
	if redirected.Load() {
		t.Fatal("cross-origin redirect received request")
	}
}
