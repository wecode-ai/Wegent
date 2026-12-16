ARG BASE_IMAGE
FROM ${BASE_IMAGE}

RUN useradd --system --user-group --create-home --shell /bin/bash wegent
COPY executor /app/executor
COPY dws /opt/wegent/dws
COPY codex /opt/wegent/codex
COPY connection-runtime /opt/wegent/connection-runtime
RUN chmod 0755 /app/executor /opt/wegent/dws \
    && find /opt/wegent/codex -type f -path '*/bin/*' -exec chmod 0755 {} + \
    && test -x /opt/wegent/codex/vendor/x86_64-unknown-linux-musl/bin/codex \
    && test -x /opt/wegent/codex/vendor/x86_64-unknown-linux-musl/bin/codex-code-mode-host \
    && ln -s /opt/wegent/codex/vendor/x86_64-unknown-linux-musl/bin/codex /usr/local/bin/codex \
    && ln -s /opt/wegent/dws /app/dws \
    && ln -sf /opt/wegent/dws /usr/local/bin/dws \
    && mkdir -p /home/wegent/.wecode/wegent-executor/bin /home/wegent/.wegent \
    && cp /app/executor /home/wegent/.wecode/wegent-executor/bin/wegent-executor \
    && ln -s /opt/wegent/connection-runtime /app/connection-runtime \
    && ln -s /opt/wegent/connection-runtime /home/wegent/.wecode/wegent-executor/bin/connection-runtime \
    && ln -s /opt/wegent/dws /home/wegent/.wecode/wegent-executor/bin/dws \
    && chown -R wegent:wegent /app /home/wegent /opt/wegent/dws
ENV HOME=/home/wegent
USER wegent
CMD ["/app/executor"]
