#!/bin/sh
set -eu

directory=${0%/*}
IFS= read -r response < "$directory/response.json"
printf '%s\n' "$directory" >> "$directory/../probes"
printf '%s\n' "$response"
