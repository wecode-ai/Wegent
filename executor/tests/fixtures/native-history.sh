#!/bin/sh
directory=${0%/*}
# Both catalog and RPC replies are compact JSON, usually without a trailing newline.
read_result() {
  result=
  IFS= read -r result < "$directory/$1.json" || [ -n "$result" ] || exit 1
}
if [ "$1" = debug ]; then
  read_result bundled_models
  printf '%s' "$result"
  exit $?
fi
cd / || exit 1
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$directory/requests.jsonl"
  # The client writes compact JSON-RPC envelopes with numeric IDs. Keep normal
  # requests in this shell so process startup cannot serialize unrelated reads.
  id=${line#*'"id":'}
  id=${id%%[!0-9]*}
  [ -n "$id" ] || continue
  method=${line#*'"method":"'}
  method=${method%%'"'*}
  prefix=
  while [ "${method#*/}" != "$method" ]; do
    prefix=$prefix${method%%/*}_
    method=${method#*/}
  done
  method=$prefix$method
  case "$method:$line" in thread_list:*'"cursor":"page-2"'*) method=thread_list_page2;; esac
  if [ "$method" = "test_stop" ]; then
    printf '{"id":%s,"result":{}}\n' "$id"
    exit 0
  fi
  [ ! -f "$directory/$method.defer" ] || continue
  while [ -f "$directory/$method.hold" ]; do sleep 0.01; done
  error_file="$directory/$method.error-once.json"
  if [ -f "$error_file" ]; then
    printf '{"id":%s,"error":' "$id"
    cat "$error_file"
    rm "$error_file"
    printf '}\n'
    continue
  fi
  if [ "$method" = thread_delete ] && [ -f "$directory/thread_delete.error-after-first.json" ]; then
    mv "$directory/thread_delete.error-after-first.json" "$error_file" || exit 1
  fi
  notification_file="$directory/$method.notifications.jsonl"
  if [ -f "$notification_file" ]; then
    cat "$notification_file"
  fi
  if [ ! -e "$directory/$method.json" ]; then
    printf '{"id":%s,"error":{"code":-32601,"message":"missing fixture %s.json"}}\n' "$id" "$method"
    continue
  fi
  read_result "$method"
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
