FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
RUN python3 -m pip uninstall --yes pip && groupadd --gid 10001 runbook \
 && useradd --uid 10001 --gid 10001 --no-create-home runbook
LABEL runbook.function.profile="python@3.12" runbook.function.release="3.12.16" runbook.function.protocol="1"
USER 10001:10001
