// SPDX-License-Identifier: Apache-2.0
package chat

// WegentResourceURL applies the same signed URL policy as +messages-resource-download.
func WegentResourceURL(endpoint string) (string, error) {
	address, _, err := resourceDownloadInfo(map[string]any{"resourceUrl": endpoint})
	return address, err
}
