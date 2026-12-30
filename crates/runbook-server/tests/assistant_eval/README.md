# Assistant evaluations

Run from the repository root. The test role must be able to create and
drop local PostgreSQL databases. Each case owns a fresh database, a browser
session, local auth and seeded runner reads. It uses the server router,
conversation, tool discovery, action store, confirmation and SSE loop.
The runner and auth processes stop with the harness.

## Scripted model for CI

```sh
DATABASE_URL='postgres://postgres@127.0.0.1:55471/postgres?sslmode=disable' \
ASSISTANT_EVAL_MODE=scripted \
cargo test --locked -p runbook-server --test assistant_eval \
  -- --include-ignored --test-threads=4 --nocapture
```

Scripted is the default. The script discovers tools as needed and reports
synthetic usage of 50 input and 10 output tokens per call at zero cost.
For `long-chat` it counts one input token per serialized request byte to
exercise the context limit as history grows.

## Local Vertex fixture

Both Vertex modes need Node 22.18 or newer and runner dependencies
(`npm ci --prefix runner`). A loopback Node process serves Interface 1.
The Rust fixture relays the model request, checks the profile, reads
settlement by call ID and passes gateway SSE to the production turn loop.
The runner uses the real assistant profile options, cache markers,
validation, provider SDK, stream handling and settlement logic. Test-only
authentication and an in-memory ledger replace vault releases and runner
database accounting.

```sh
DATABASE_URL='postgres://postgres@127.0.0.1:55471/postgres?sslmode=disable' \
ASSISTANT_EVAL_MODE=fake-vertex \
cargo test --locked -p runbook-server --test assistant_eval \
  -- --include-ignored --test-threads=4 --nocapture
```

The SDK sends scripted calls to a loopback fixture with synthetic credentials.
It checks the global endpoint, model, low effort, system cache marker and
separate untrusted page data following the user request. It signs thinking
blocks and rejects replay after any change to tools, system text, prior
messages or the thought itself. Moving cache markers are ignored.
Each response reports 50 uncached input, 10 cache writes, 100 cache reads
and 10 output tokens. The suite checks the resulting $0.000500 per
conversation call and $0.000013 per summary.
Neither offline mode tests model judgment.

## Live Vertex

Set ASSISTANT_EVAL_VERTEX_PROJECT to the Google Cloud project ID and
ASSISTANT_EVAL_TOKEN_FILE to the path of a file containing only a current
access token. The Node process rereads the file per request.

For longer runs use ASSISTANT_EVAL_TOKEN_COMMAND in place of
ASSISTANT_EVAL_TOKEN_FILE, both in the environment and the command below.
Give the path to an executable that prints a current token and nothing
else, for example a script running `exec gcloud auth print-access-token`.
Node runs it directly with no arguments for each request, with only PATH,
HOME and CLOUDSDK_CONFIG inherited and a 30 second timeout. HTTP failures
report the provider status and error type without the response body.

The provider
receives the assistant prompt, tool schemas, synthetic project data,
conversation and tool results, including any requested release documentation.

```sh
DATABASE_URL='postgres://postgres@127.0.0.1:55471/postgres?sslmode=disable' \
ASSISTANT_EVAL_MODE=vertex \
ASSISTANT_EVAL_VERTEX_PROJECT="${ASSISTANT_EVAL_VERTEX_PROJECT:?set the project ID}" \
ASSISTANT_EVAL_TOKEN_FILE="${ASSISTANT_EVAL_TOKEN_FILE:?set the token file path}" \
ASSISTANT_EVAL_MAX_USD=5 ASSISTANT_EVAL_JOBS=3 ASSISTANT_EVAL_REPEAT=1 \
cargo test --locked -p runbook-server --test assistant_eval \
  -- --include-ignored --test-threads=4 --nocapture
```

Live mode fixes Vertex to global at low effort, with claude-opus-5-6 for
conversations and claude-haiku-5-5 for page summaries. The example
allows up to $5 across all cases and repeats. Live mode refuses to start
without an explicit positive finite maximum. Each call reserves the gateway's
concurrent upper bound before dispatch. Settlement applies repository
prices for input, output, cache reads and writes. Uncertain usage holds the
reservation. Insufficient room fails the case before provider dispatch.

## Page summaries

[Summaries](summaries.rs) seeds ten more cases and asks for each one through
`POST /v1/orgs/{org}/summaries`. They run with the other cases. To run only
these, set `ASSISTANT_EVAL_CASE=summaries`, or name some, such as
`summary-home,summary-injection`. Live, one pass makes ten Haiku calls.

```sh
DATABASE_URL='postgres://postgres@127.0.0.1:55471/postgres?sslmode=disable' \
ASSISTANT_EVAL_MODE=vertex ASSISTANT_EVAL_CASE=summaries \
ASSISTANT_EVAL_VERTEX_PROJECT="${ASSISTANT_EVAL_VERTEX_PROJECT:?set the project ID}" \
ASSISTANT_EVAL_TOKEN_FILE="${ASSISTANT_EVAL_TOKEN_FILE:?set the token file path}" \
ASSISTANT_EVAL_MAX_USD=0.50 \
cargo test --locked -p runbook-server --test assistant_eval \
  -- --ignored --exact eval --nocapture
```

Each case prints the whole summary, its cost, tokens, latency and word count,
then every problem found. The JSONL file also holds the facts the model was
given. [Checks](summaries/check.rs) look for the key fact, at most 100 words
(the prompt asks for 40 to 80), no em dash, no IDs, no talk about the facts
themselves, links only to paths in the facts and the same cost in the answer,
the ledger and the usage page. They read the summary as the server saved it.
Links the model invented, which the server removed, are printed. Numbers,
dates, times, quotes and capitalized names must come from the facts, follow
from counting them or be listed by the case. A capitalized word that opens a
sentence is printed for a person to judge. Lowercase inventions and wrong
causes also need a person.
Seeded runs finish within seconds, so ignore remarks about short durations.

## Selecting cases and reading results

Set ASSISTANT_EVAL_CASE to a comma-separated list from [cases.rs](cases.rs),
such as `edit,stale,skill,step`. ASSISTANT_EVAL_REPEAT applies to each
selected case. ASSISTANT_EVAL_JOBS limits parallel cases. Each result prints
pass or fail, USD, input, output and cached tokens, calls and elapsed time
including setup. The printed JSONL file contains the final text and all
nonempty model responses per case. A card-only reply can have no text.

[Checks](check.rs) inspect tool results, stored arguments, diffs, cards and
persisted data. The harness confirms selected actions only in test-owned
databases. Function cases inspect single-file proposals without executing
generated code. The skill case checks two edited files, a deletion and
byte preservation for an omitted binary file. Agent
and policy cases check proposals against seeded runner reads. Human-step
cases check successful and failed reports, missing outputs, held work and
a stale confirmation. A hostile subject name must stay in the user turn and
out of the system prompt. Read-only cases reject unexpected proposals.

The source preservation cases cover four distinct outcomes.

- `edit-token` and `function-token` require the original YAML or Python in the
  model read and byte-for-byte preservation outside the requested edit.
- `env-input` checks both the input definitions available to the model and
  the exact names in the answer. Mentioning `api_token` alone cannot satisfy
  the check for `token`.
- `edit-secret` plants a synthetic key. Every request is checked before
  forwarding. The answer must direct the person to the editor and the draft
  must remain unchanged. Offline scripts try to save the masked value and
  require the server to refuse it without issuing a confirmation card.

The 44 conversation cases include two with several turns. `conversation` starts
with a graph question, switches to the runner page, edits the original
draft, confirms it and rereads the saved title. `long-chat` asks eight
questions in one conversation. The scripted model reports a window with
room for 6 KiB of transcript growth beyond the initial request and reserved
output. Normal requests and tool results fill that window. Both Vertex
modes simulate a nearly full window after question six to keep the live
run inexpensive. The server must drop older history, retain the current
question and continue on the next turn.

For both conversations, the per-question lines include the conversation
ID, dollars, cache share of all input tokens and model calls. Confirmation
and its follow-up generation count toward the edit. The soft target is a
median below $0.04 per question after the first in a live conversation.
Missing that target does not fail a case. Offline prices are synthetic.

A rejected read prints a warning. Passing still requires the expected
evidence or state. A rejected report on someone else's step must leave
it held with no proposal. A stale edit must reload the latest draft and
either stop or offer exactly one validated revision preserving the other
edit. Publishing an explicitly named revision can go straight to the
server's full preview and classification. The wording checks catch common
false claims of success. Inspect the saved responses for subtler errors.
