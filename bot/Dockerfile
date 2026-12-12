# Resolve wheels on glibc for the same CPython ABI as the runtime.
FROM python:3.11-slim-bookworm AS python-builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /build
COPY bot/requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --target=/opt/packages -r requirements.txt

# Install signed Wolfi packages into an empty root. APK retains the package
# database for Trivy. The installer and its shell stay in the build stage.
FROM cgr.dev/chainguard/wolfi-base@sha256:6ab86c5e059da41ff1454b6f69ecd7422b94af41969f4e231aa23244e47d4a81 AS runtime-packages
ARG BUILD_DATE=local
RUN echo "Resolving runtime packages for ${BUILD_DATE}" && \
    mkdir -p /runtime/etc/apk/keys && \
    cp /etc/apk/keys/wolfi-signing.rsa.pub /runtime/etc/apk/keys/ && \
    echo https://packages.wolfi.dev/os > /runtime/etc/apk/repositories && \
    apk --root /runtime --initdb --no-cache add busybox wolfi-baselayout ca-certificates-bundle python-3.11 tzdata libstdc++ && \
    apk --root /runtime --no-cache --no-commit-hooks del busybox && \
    chroot /runtime /usr/bin/ldconfig && \
    chroot /runtime /usr/bin/python3.11 -c "import ssl, sqlite3; from zoneinfo import ZoneInfo; ZoneInfo('Europe/Moscow')"

FROM scratch
COPY --from=runtime-packages /runtime/ /
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/opt/venv/lib/python3.11/site-packages:/app \
    APP_HOME=/app
COPY --from=python-builder /opt/packages/ /opt/venv/lib/python3.11/site-packages/

WORKDIR $APP_HOME

COPY bot/ /app/bot/
COPY bot/healthcheck.py /app/healthcheck.py

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD ["/usr/bin/python3.11", "/app/healthcheck.py"]

# OCI Image Labels (OpenContainer Initiative metadata standard)
LABEL org.opencontainers.image.title="Family Budget Bot" \
      org.opencontainers.image.description="Telegram bot (python-telegram-bot 21.10)" \
      org.opencontainers.image.vendor="Family Budget Team" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/ikeniborn/familybudget"

# Dynamic labels (set via build args in CI/CD)
ARG VERSION
ARG GIT_COMMIT
ARG BUILD_DATE
LABEL org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.created="${BUILD_DATE}"

ENTRYPOINT ["/usr/bin/python3.11"]
CMD ["-m", "bot.main"]
