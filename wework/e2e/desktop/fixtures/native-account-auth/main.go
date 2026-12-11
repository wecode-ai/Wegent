// Exercise a non-Python provider through the production SDK and native broker.
package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"time"

	pluginauth "github.com/wegent/plugin-auth-go"
)

func main() {
	home := os.Getenv("HOME")
	if !filepath.IsAbs(home) {
		os.Exit(1)
	}
	provider := pluginauth.Provider{
		Authorize: func(context.Context) (pluginauth.Account, error) {
			generation := strconv.FormatInt(time.Now().UnixNano(), 10)
			credential := pluginauth.Credential{
				"account":       "native@example.test",
				"access_token":  "synthetic-native-authorized-" + generation,
				"refresh_token": "synthetic-native-refresh-" + generation,
				"expires_at":    time.Now().Add(time.Hour).Unix(),
			}
			data, err := json.Marshal(credential)
			if err != nil {
				return pluginauth.Account{}, err
			}
			if err := os.WriteFile(filepath.Join(home, "native-account-source.json"), data, 0600); err != nil {
				return pluginauth.Account{}, err
			}
			marker, err := os.OpenFile(filepath.Join(home, "native-account-authorize.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
			if err != nil {
				return pluginauth.Account{}, err
			}
			defer marker.Close()
			if err := json.NewEncoder(marker).Encode(map[string]any{
				"accountId": "native@example.test", "providerPid": os.Getpid(), "adapterPid": os.Getppid(),
			}); err != nil {
				return pluginauth.Account{}, err
			}
			return pluginauth.Account{ID: "native@example.test", Credential: credential}, nil
		},
		Export: func(context.Context) (pluginauth.Account, error) {
			data, err := os.ReadFile(filepath.Join(home, "native-account-source.json"))
			if err != nil {
				return pluginauth.Account{}, err
			}
			var credential pluginauth.Credential
			if err := json.Unmarshal(data, &credential); err != nil {
				return pluginauth.Account{}, err
			}
			return pluginauth.Account{ID: "native@example.test", Credential: credential}, nil
		},
		Revoke: func(_ context.Context, credential pluginauth.Credential) error {
			if credential["account"] != "native@example.test" {
				return pluginauth.ErrProvider
			}
			return os.WriteFile(filepath.Join(home, "native-account-revoked"), []byte("revoked"), 0600)
		},
	}
	if pluginauth.Serve(context.Background(), "native", "oauth2", provider, os.Args[1:]) != nil {
		os.Exit(1)
	}
}
