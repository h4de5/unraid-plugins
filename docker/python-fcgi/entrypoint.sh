#!/bin/sh
# python-fcgi entrypoint.
#
# 1. Load environment variables from $REQUIREMENTS_DIR/.env (if present).
#    This lets each app provide its own config (secrets, keys, toggles)
#    without adding env vars to the container template.
# 2. Optionally install Python packages from $REQUIREMENTS_DIR/requirements.txt
#    into $REQUIREMENTS_DIR/site-packages (a persistent bind mount). The install
#    is skipped when requirements.txt is unchanged since the last successful run,
#    so a plain container restart does not reinstall anything.
# 3. Start fcgiwrap on the shared Unix socket.

set -u

# The mount point env var is REQUIREMENTS_DIR (plural). Default to /requirements.
: "${REQUIREMENTS_DIR:=/requirements}"

REQ_FILE="$REQUIREMENTS_DIR/requirements.txt"
ENV_FILE="$REQUIREMENTS_DIR/.env"
SITE_PACKAGES="$REQUIREMENTS_DIR/site-packages"
MARKER="$REQUIREMENTS_DIR/.requirements.sha256"

# Make sure the mount points exist (harmless if they are bind-mounted).
mkdir -p "$REQUIREMENTS_DIR" "$SITE_PACKAGES" /sock 2>/dev/null || true

# --- Load .env (secrets/config, never committed) ---
if [ -f "$ENV_FILE" ]; then
    echo "[python-fcgi] loading environment from $ENV_FILE"
    set -a
    # shellcheck disable=SC1090
    if ! . "$ENV_FILE" 2>/dev/null; then
        echo "[python-fcgi] WARNING: could not parse $ENV_FILE; continuing without it." >&2
    fi
    set +a
else
    echo "[python-fcgi] no $ENV_FILE present; skipping env load."
fi

# --- Install user-provided requirements (persistent + idempotent) ---
if [ -f "$REQ_FILE" ]; then
    CURRENT_HASH=$(sha256sum "$REQ_FILE" 2>/dev/null | awk '{print $1}')
    if [ -z "$CURRENT_HASH" ]; then
        echo "[python-fcgi] WARNING: could not hash $REQ_FILE; attempting install anyway." >&2
        CURRENT_HASH="unknown"
    fi

    STORED_HASH=""
    if [ -f "$MARKER" ]; then
        STORED_HASH=$(cat "$MARKER" 2>/dev/null)
    fi

    if [ "$CURRENT_HASH" != "$STORED_HASH" ]; then
        echo "[python-fcgi] requirements.txt changed or first run; installing into $SITE_PACKAGES ..."
        if pip install --no-cache-dir --target "$SITE_PACKAGES" -r "$REQ_FILE"; then
            printf '%s\n' "$CURRENT_HASH" > "$MARKER"
            echo "[python-fcgi] requirements installed successfully."
        else
            RC=$?
            echo "[python-fcgi] ERROR: pip install failed (exit $RC). Container will not start." >&2
            echo "[python-fcgi] ERROR: fix $REQ_FILE and restart the container." >&2
            exit "$RC"
        fi
    else
        echo "[python-fcgi] requirements.txt unchanged; skipping install."
    fi
else
    echo "[python-fcgi] no $REQ_FILE present; skipping install."
fi

# --- PYTHONPATH: auto-installed site-packages + any user-provided extras ---
if [ -n "${PYTHONPATH:-}" ]; then
    export PYTHONPATH="$SITE_PACKAGES:$PYTHONPATH"
else
    export PYTHONPATH="$SITE_PACKAGES"
fi

# --- fcgiwrap lifecycle ---
rm -f "$FCGI_SOCKET"

fcgiwrap -s "unix:$FCGI_SOCKET" -c "$FCGI_CHILDREN" -f &
FCGI_PID=$!

while [ ! -S "$FCGI_SOCKET" ]; do
    if ! kill -0 "$FCGI_PID" 2>/dev/null; then
        echo "[python-fcgi] ERROR: fcgiwrap exited before creating the socket." >&2
        wait "$FCGI_PID"
        exit $?
    fi
    sleep 0.2
done

chmod 0666 "$FCGI_SOCKET" 2>/dev/null || true

wait "$FCGI_PID"
stderr:
