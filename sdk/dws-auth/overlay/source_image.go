// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/DingTalk-Real-AI/dingtalk-workspace-cli/internal/helpers"
)

const (
	downloadSourceImage = "download-source-image"
	maxSourceImageBytes = 8 * 1024 * 1024
)

// Reconstruct a fixed CLI command so argument values never become CLI switches.
func sourceImageArguments(args []string) []string {
	command := []string{"chat", "message", "download-media"}
	if len(args) < len(command) || !slices.Equal(args[:len(command)], command) {
		return nil
	}
	fields := make(map[string]string, 5)
	for index := len(command); index < len(args); index++ {
		flag, value, inline := strings.Cut(args[index], "=")
		switch flag {
		case "--type", "--resource-id", "--message-id", "--open-conversation-id", "--format":
		default:
			return nil
		}
		if !inline {
			index++
			if index == len(args) {
				return nil
			}
			value = args[index]
		}
		if value == "" || strings.HasPrefix(value, "-") || len(value) > 4096 || strings.ContainsFunc(value, func(r rune) bool {
			return unicode.IsSpace(r) || unicode.IsControl(r)
		}) {
			return nil
		}
		if _, duplicate := fields[flag]; duplicate {
			return nil
		}
		fields[flag] = value
	}
	if fields["--type"] != "mediaId" ||
		(fields["--format"] != "" && fields["--format"] != "json") {
		return nil
	}
	for _, key := range []string{"--type", "--resource-id", "--message-id", "--open-conversation-id"} {
		if fields[key] == "" {
			return nil
		}
		command = append(command, key+"="+fields[key])
	}
	return append(command, "--format=json")
}

func runSourceImage(ctx context.Context, directory string, args []string, token string) error {
	output := filepath.Join(directory, "source-image")
	// Use the existing MCP request and response parser, replacing only the
	// unbounded HTTP download while the private CLI command runs.
	helpers.SetHTTPGetFile(func(_ context.Context, endpoint string, headers map[string]string, destination string) error {
		if destination != output {
			return denied
		}
		return downloadImageFile(ctx, endpoint, headers, output)
	})
	defer helpers.SetHTTPGetFile(nil)
	// Upstream diagnostics can contain signed URLs. Only the image crosses
	// the adapter boundary.
	discard, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		return denied
	}
	originalStderr := os.Stderr
	os.Stderr = discard
	defer func() {
		os.Stderr = originalStderr
		discard.Close()
	}()
	if _, err := executeCLI(append(args, "--output="+output)); err != nil {
		return denied
	}
	image, err := readSourceImage(output)
	if err != nil || bytes.Contains(image, []byte(token)) {
		return denied
	}
	return json.NewEncoder(os.Stdout).Encode(struct {
		ImageBase64 []byte `json:"imageBase64"`
	}{image})
}

func downloadImageFile(ctx context.Context, endpoint string, headers map[string]string, path string) error {
	address, err := url.Parse(endpoint)
	if err != nil || address.Scheme != "https" || address.Host == "" || address.User != nil {
		return denied
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return denied
	}
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	client := &http.Client{
		Timeout: 30 * time.Second,
		CheckRedirect: func(redirect *http.Request, via []*http.Request) error {
			if len(via) >= 10 || redirect.URL.Scheme != address.Scheme || !strings.EqualFold(redirect.URL.Host, address.Host) || redirect.URL.User != nil {
				return denied
			}
			return nil
		},
	}
	response, err := client.Do(request)
	if err != nil {
		return denied
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.ContentLength > maxSourceImageBytes {
		return denied
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return denied
	}
	size, writeErr := io.Copy(file, io.LimitReader(response.Body, maxSourceImageBytes+1))
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil || size > maxSourceImageBytes {
		return denied
	}
	return nil
}

func readSourceImage(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, denied
	}
	defer file.Close()
	image, err := io.ReadAll(io.LimitReader(file, maxSourceImageBytes+1))
	if err != nil || len(image) > maxSourceImageBytes {
		return nil, denied
	}
	switch http.DetectContentType(image) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return image, nil
	default:
		return nil, denied
	}
}
