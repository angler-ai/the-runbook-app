ARG SANDBOX_BASE=node:26.8.1-bookworm-slim@sha256:367679cf9792759492a486e4aa4b421764d71a9546a6dae8aab81a99eb797b3e
FROM golang:1.23-bookworm@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db AS helper
WORKDIR /src
COPY runner/packages/sandbox-ctl/helper/go.mod runner/packages/sandbox-ctl/helper/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/helper .

FROM ${SANDBOX_BASE}
COPY --from=helper /out/helper /runbook-trusted/helper
COPY runner/bin/function/ /runbook-trusted/function/
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash coreutils git curl jq python3 python3-pip python3-venv ripgrep unzip ca-certificates procps util-linux groff-base bsdextrautils \
 && rm -rf /var/lib/apt/lists/*
# The AWS CLI, for steps that hold an `aws-keys` credential. It gets stand-in
# keys: the gateway signs its requests. To update it, check the zip's .sig with
# the AWS CLI Team PGP key (FB5DB77FD5C118B80511ADA8A6310ACC4672475C) and pin
# the new SHA-256 for both architectures.
ARG AWS_CLI_VERSION=2.44.10
RUN set -eu; cd "$(mktemp -d)"; \
  case "$(dpkg --print-architecture)" in \
    amd64) arch=x86_64 sha=63c906355a263ac275dad2bc812e2c22652822575b72ee521c3771a6b7c15765 ;; \
    arm64) arch=aarch64 sha=469277ce294bcdce45e03f076c04e86ff68baf06c9df4c8240b4b37607b7154b ;; \
    *) echo 'No AWS CLI for this architecture' >&2; exit 1 ;; \
  esac; \
  curl -fsS --retry 3 -o awscli.zip "https://awscli.amazonaws.com/awscli-exe-linux-$arch-$AWS_CLI_VERSION.zip"; \
  echo "$sha  awscli.zip" | sha256sum -c -; \
  unzip -q awscli.zip; \
  rm -rf aws/dist/aws_completer aws/dist/awscli/data/ac.index aws/dist/awscli/examples/*/; \
  mv aws/dist /usr/local/aws-cli; \
  ln -s /usr/local/aws-cli/aws /usr/local/bin/aws; \
  install -Dm644 aws/THIRD_PARTY_LICENSES /usr/share/doc/aws-cli/THIRD_PARTY_LICENSES; \
  rm -rf "$PWD"; \
  aws --version; aws logs start-query help > /dev/null
COPY runner/bin/sandbox.mjs /usr/local/lib/runbook-sandbox.mjs
