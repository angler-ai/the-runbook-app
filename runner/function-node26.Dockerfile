FROM node:26.8.1-bookworm-slim@sha256:367679cf9792759492a486e4aa4b421764d71a9546a6dae8aab81a99eb797b3e
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* \
 && groupadd --gid 10001 runbook && useradd --uid 10001 --gid 10001 --no-create-home runbook
LABEL runbook.function.profile="node@26" runbook.function.release="26.8.1" runbook.function.protocol="1"
USER 10001:10001
