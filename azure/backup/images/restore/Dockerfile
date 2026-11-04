# Restore-test image. Extension versions must equal production (recorded in each backup
# manifest and checked by restore-test.sh): vector 0.8.2, PostGIS 3.6.4.
# Build with images/build.sh, which pins the base by digest and records the result.
ARG BASE=postgres:17-bookworm
FROM ${BASE}
ARG PGVECTOR_VERSION=0.8.2
ARG POSTGIS_VERSION=3.6.4
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates jq awscli util-linux git make gcc \
      postgresql-server-dev-17 "postgresql-17-postgis-3=${POSTGIS_VERSION}*" "postgresql-17-postgis-3-scripts=${POSTGIS_VERSION}*"; \
    git clone --depth 1 --branch "v${PGVECTOR_VERSION}" https://github.com/pgvector/pgvector.git /tmp/pgvector; \
    make -C /tmp/pgvector OPTFLAGS="" && make -C /tmp/pgvector install; \
    rm -rf /tmp/pgvector; \
    apt-get purge -y git make gcc postgresql-server-dev-17; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*
# Fail the build if the installed extension versions are not the pinned ones.
RUN set -eux; \
    grep -q "default_version = '${PGVECTOR_VERSION}'" /usr/share/postgresql/17/extension/vector.control; \
    ls /usr/share/postgresql/17/extension/ | grep -q "^postgis--${POSTGIS_VERSION}.sql$"; \
    for t in jq aws runuser psql pg_restore initdb pg_ctl sha256sum; do command -v "$t"; done
COPY restore-test.sh /usr/local/bin/restore-test.sh
RUN chmod 0755 /usr/local/bin/restore-test.sh && bash -n /usr/local/bin/restore-test.sh
