# Nightly backup image: PostgreSQL 17 client tools plus the AWS CLI, curl, jq and CA
# certificates, so the job installs nothing at runtime. Build with images/build.sh.
ARG BASE=postgres:17-alpine
FROM ${BASE}
RUN apk add --no-cache bash curl jq aws-cli ca-certificates coreutils \
 && for t in bash aws curl jq psql pg_dump sha256sum; do command -v "$t"; done
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh && bash -n /usr/local/bin/backup.sh
