#!/bin/sh
root=$WEGENT_GITHUB_CONTEXT_FIXTURE
printf '%s|%s\n' "$1 $2" "$GH_CONFIG_DIR" >> "$root/calls"
barrier() {
  : > "$root/entered"
  while [ ! -f "$root/release" ]; do sleep 0.01; done
}
case "$1 $2" in
  'api user')
    if [ "$WEGENT_GITHUB_CONTEXT_TEST_CASE" = initial_health ]; then barrier; fi
    test -f "$GH_CONFIG_DIR/ready" || exit 4 ;;
  'config get')
    if [ ! -f "$GH_CONFIG_DIR/active" ]; then
      printf 'could not find key "user"\n' >&2; exit 1
    fi
    if [ "$WEGENT_GITHUB_CONTEXT_TEST_CASE" = logout ] && [ ! -f "$root/entered" ]; then barrier; fi
    printf 'review-user\n'
    ;;
  'auth logout')
    rm "$GH_CONFIG_DIR/active"
    : > "$GH_CONFIG_DIR/logout-written"
    ;;
  'auth login')
    printf '! First copy your one-time code: ABCD-1234\nOpen this URL to continue in your web browser: https://github.com/login/device\n' >&2
    if [ "$WEGENT_GITHUB_CONTEXT_TEST_CASE" = login_verification ]; then
      barrier
    else
      : > "$GH_CONFIG_DIR/ready"
    fi
    : > "$GH_CONFIG_DIR/login-written"
    ;;
  *) exit 99 ;;
esac
