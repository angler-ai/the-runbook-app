FROM node:24.12.0-bookworm-slim@sha256:7326fb2dbdce998edd72140946851be64ef4a643e8715e138ca467e8e9d92c99
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* \
 && groupadd --gid 10001 runbook && useradd --uid 10001 --gid 10001 --no-create-home runbook
LABEL runbook.function.profile="node@24" runbook.function.release="24.12.0" runbook.function.protocol="1"
USER 10001:10001
