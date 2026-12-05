# Pinned base: 3.14 on Alpine 3.24. Docker Hub's alpine variant tags are
# <minor>-alpine<ver> (e.g. 3.14-alpine3.24); there is no 3.14-alpine3.24 tag.
FROM python:3.14-alpine3.24

# fcgiwrap bridges FastCGI to CGI, the same socket model php-fpm uses, so the
# web server (NPMplus) only needs fastcgi_pass. Build deps are included so that
# requirements.txt entries needing C extensions (e.g. cryptography) can compile
# when no matching wheel is available on Alpine/musl.
RUN apk add --no-cache fcgiwrap gcc musl-dev libffi-dev openssl-dev

# Bake base dependencies in at build time (plan section 5.2, option A) so they
# survive container recreation. requirements.txt may be comment-only. User-level
# dependencies are additionally installed at runtime from the RequirementsDir
# mount (see entrypoint.sh) and persist across container recreation.
COPY requirements.txt /etc/python-fcgi/requirements.txt
RUN pip install --no-cache-dir -r /etc/python-fcgi/requirements.txt

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Persistent mount point for user-provided requirements.txt + site-packages.
# Created here so it exists even without a bind mount (ephemeral fallback).
RUN mkdir -p /requirements/site-packages

# FCGI_SOCKET is fixed to the container path /sock (the shared host socket
# directory is bind-mounted there). FCGI_CHILDREN is a starting value for
# small scripts, not heavy load.
ENV PYTHONUNBUFFERED=1 \
    FCGI_CHILDREN=4 \
    FCGI_SOCKET=/sock/python-fcgi.sock \
    PYTHONPATH=/requirements/site-packages

# The entrypoint owns the fcgiwrap lifecycle (socket cleanup + chmod), so there
# is no separate CMD to keep in sync.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]