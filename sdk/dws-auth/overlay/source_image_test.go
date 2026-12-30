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
	"net/url"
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

// Route signed fixture URLs to a real TLS server without changing the host
// seen by the download policy or allowing an external network request.
func routeImageFixture(t *testing.T, server *httptest.Server) {
	t.Helper()
	target, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	transport := server.Client().Transport
	http.DefaultTransport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "bucket.oss-cn-hangzhou.aliyuncs.com" {
			if r.URL.Scheme != "https" {
				t.Fatal("signed request sent without TLS")
			}
			r = r.Clone(r.Context())
			r.URL.Host = target.Host
		} else if r.URL.Hostname() != "127.0.0.1" {
			t.Errorf("unexpected network destination %q", r.URL.Host)
			return nil, denied
		}
		return transport.RoundTrip(r)
	})
}

func TestSourceImageRunsUpstreamWithTheSuppliedAccount(t *testing.T) {
	var expected bytes.Buffer
	if err := png.Encode(&expected, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	var downloads atomic.Int32
	mediaServer := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		downloads.Add(1)
		if request.URL.RequestURI() != "/a%2Fb?Signature=a%2Bb%3D&Expires=123" {
			t.Error("signed object path or query changed")
		}
		if request.Header.Get("X-Fixture-Download") != "signed" || request.Header.Get("Authorization") != "" {
			t.Error("download did not use only its signed headers")
		}
		response.Write(expected.Bytes())
	}))
	defer mediaServer.Close()
	routeImageFixture(t, mediaServer)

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
				"resourceUrl": "http://bucket.oss-cn-hangzhou.aliyuncs.com/a%2Fb?Signature=a%2Bb%3D&Expires=123",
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

func TestSourceImageRejectsUnsafeOrigins(t *testing.T) {
	original := http.DefaultTransport
	defer func() { http.DefaultTransport = original }()
	http.DefaultTransport = roundTrip(func(*http.Request) (*http.Response, error) {
		t.Error("unsafe origin reached the network")
		return nil, denied
	})
	for _, endpoint := range []string{
		"http://example.com", "http://oss-cn-hangzhou.aliyuncs.com.example.com",
		"http://bucket.oss-cn-hangzhou-internal.aliyuncs.com", "http://user@oss.aliyuncs.com",
		"http://oss.aliyuncs.com:80", "https://example.com",
	} {
		if _, err := downloadSourceImageBytes(context.Background(), endpoint, nil); err == nil {
			t.Errorf("accepted unsafe origin %q", endpoint)
		}
	}
}

func TestSourceImageRejectsOversizeAndCrossOriginDownload(t *testing.T) {
	var redirected atomic.Bool
	var requests atomic.Int32
	redirectTarget := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		redirected.Store(true)
	}))
	defer redirectTarget.Close()
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		requests.Add(1)
		if request.URL.Path == "/redirect" {
			http.Redirect(response, request, redirectTarget.URL, http.StatusFound)
			return
		}
		response.WriteHeader(http.StatusOK)
		response.(http.Flusher).Flush()
		response.Write(bytes.Repeat([]byte{'x'}, maxSourceImageBytes+2))
	}))
	defer server.Close()
	routeImageFixture(t, server)
	const origin = "https://bucket.oss-cn-hangzhou.aliyuncs.com"
	for _, endpoint := range []string{origin + "/large", origin + "/redirect"} {
		if _, err := downloadSourceImageBytes(context.Background(), endpoint, nil); err == nil {
			t.Fatalf("accepted unsafe download %s", endpoint)
		}
	}
	if requests.Load() != 2 {
		t.Fatal("both download checks must reach the fixture")
	}
	if redirected.Load() {
		t.Fatal("cross-origin redirect received request")
	}
}
