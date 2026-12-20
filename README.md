# TestPigeon

TestPigeon runs browser checks from a local web console and keeps the results
in SQLite. The starter pack tests the console itself. It needs no account,
API key, model provider or private checkout.

## Quick start

Use Node.js 24.12 or newer and pnpm 10.29.3. From a terminal run

```sh
git clone https://github.com/theZenNana/testpigeon.git
cd testpigeon
pnpm run setup:local
pnpm start
```

Setup installs the locked dependencies and Playwright Chromium, then checks
the console. A fresh install needs access to the package registry and browser
download service. Chromium also needs its system libraries.

Open [Scenarii](http://127.0.0.1:7427/cases) and choose **Rulează** on the
demo row. The browser opens the console, checks the active engine and navigates
to the case list. The result appears under **Rulări**. The UI is in Romanian.
The console listens on loopback. History defaults to
`~/.local/share/testpigeon`. Override the directory with `MSQA_DIR` and
the port with `MSQA_PORT`. Never share a state directory between coordinators.

## Decision engine

The footer shows **Motor Rattle** or **Motor TypeScript**. On Linux x86-64
the console sends live decisions to one sandboxed Rattle process. The worker
selects a job from an unordered queue, scans the history of the current
scenario version and determines which stage can run. It directs each run
and review, including recovery if a save fails. It also checks model choices,
evidence, cancellations, review results and archive eligibility.

The [80 rules by topic](rattle/README.md) define actions and verdicts.
Their [reference tests](rattle/tests/) live separately. The
[worker](rattle/src/worker.rt) processes queue, history, review and batch status
requests with [stream helpers](rattle/src/streams.rt). TypeScript handles the UI, HTTP,
MCP, input parsing, browser and model calls, filesystem access, timers and
SQL. It supplies facts and performs the actions the worker requests. SQLite
holds the transaction lock across selection and the guarded update. Each
pack supplies its tests and environment-specific restrictions.

For `GET /automation?batchId=…`, Rattle computes in one scan status counts,
reviews, missing/unverified count, blocked flag, verdict and a page of up to 20
failures after `offset`. TypeScript reads SQLite, picks each model's latest
review, sends anonymous facts, builds metadata and JSON, and cleans evidence.

- `TESTPIGEON_ENGINE=auto` is the default. Linux x86-64 tries the bundled
  Rattle executable. It needs Bubblewrap (`bwrap`) and permission to create
  unprivileged user namespaces. If the sandbox or worker is unavailable,
  the console shows TypeScript and logs the reason. Other platforms use
  TypeScript without starting the native executable.
- `TESTPIGEON_ENGINE=typescript` uses the exported decisions without a native process.
- `TESTPIGEON_ENGINE=rattle` requires the Linux x86-64 worker and sandbox.
  An unavailable worker stops startup.

At startup the console verifies the executable's SHA-256 digest and checks
64 stage combinations against an independent TypeScript reference. It then
opens the persistent worker and probes the queue, history and review scans
(batch status is covered by `test/batch-status.test.ts`). A Node worker thread
handles the pipes so synchronous SQLite callbacks can consult Rattle. Each
request has a five-second timeout. The host caches repeated pure predicates.
It sends queue scans and state transitions to Rattle each time.

The portable engine implements these scans (including batch status) in
TypeScript and uses exported Rattle answers for individual rules. `make compare`
checks all 14,460 input combinations across 80 rules and compares the scans. An invalid reply or a
stopped worker fails the operation. The console never switches engines
during a run.

Rattle is an experimental research preview, compiled without formal
proofs. See [Anthropic's security notes](https://github.com/anthropics/rattle#security-considerations).

The Linux release has been tested with both engines. Selection for Windows,
macOS and Linux ARM has been tested with simulated platform values. Native
Windows, macOS and ARM runs remain unverified.

## Cases and checks

`packs/demo/midscene.config.ts` exports the starter case. A local case has a
unique slug, a title and an async function receiving a fresh Playwright page
and a step callback. Each check must await its step. A test with no steps fails.
Set `MSQA_PACK` to an absolute directory containing a trusted pack to replace the
demo. Pack code runs as the current user. Keep private packs and their
credentials outside the repository. Target-specific variables returned by a
pack's `prepare` function must use the `PACK_` prefix. To label runs with
release tags, set `TESTPIGEON_TARGET_REPO` to the application's local Git checkout.

`pnpm check` checks types, engine selection and both console startup paths.
Set `TESTPIGEON_BROWSER_TEST=1` for the end-to-end browser checks. The demo
opens only loopback pages. `pnpm mcp` runs the stdio adapter.

## Building the worker from source

The bundled `native/linux-x64/core` is ready to run. The commands below are
for developers rebuilding it. After editing the rules, streams or worker under `rattle/`, run
`make export` to generate the dispatcher, bindings and portable answers.
Only the build directory contains the combined source (`build/rattle/main.rt`).
The sorted filenames in `rattle/rules/` preserve the protocol order.
Keep rules and reference tests unchanged in implementation PRs.
Run `make check-pr BASE=main` for implementation changes or
`make check-rules BASE=main` for an approved rule change. Replace `main`
with the PR's target branch. Both checks include local edits.
Review the changes, install `build/core` as `native/linux-x64/core` and update
the SHA-256 digest in `src/rattle.ts`. Run `make compare` and `pnpm check`. The upstream license and notices are under
`third-party/rattle`. The console is based on Midscene QA v0.5.3.

Run from the root of this repository with Node 24 or newer and GNU Make.

```sh
make test
make demo
make compare
```

`make test` runs the TypeScript tests without Rattle. The other targets require the
local build prerequisites below. The demo prints five examples. The comparison
checks every input combination, records across buffer boundaries and malformed
input. A missing worker, a timeout or an invalid reply fails the comparison.
The TypeScript result remains available in `expected`.

To compare the rebuilt worker, TypeScript rules and console with synthetic
history, point the reference test at this checkout with dependencies installed.

```sh
TESTPIGEON_REFERENCE="$PWD" make reference
```

This imports `scenarioState` from `console/store.ts` with `MSQA_OFFLINE=1`.
The test generates 64 synthetic run histories in memory. It includes stages
starting at the exact end of their predecessor and stages starting too early.
It never reads a real run history.

## Decision and wire format

A single decision uses a one-byte rule tag, one ASCII bit per
argument in declaration order and LF. The response is a zero-based digit
selecting the result label above the function, followed by LF.
For example, `A111001` returns `2`, the Playwright stage.
`src/spec.ts` lists the generated rule names, tags, bits and result labels.

For a scan, each delimiter and each row occupies one line. The host sends
facts, timestamps and order keys. Run IDs, evidence, prompts and credentials
stay outside the worker.

- `[` and `]` enclose queue candidates. The worker returns the one-based
  position of the earliest eligible row, or zero for an empty selection.
- `#` starts a newest-first history. `%0` or `%1` ends it and specifies
  whether replay is required. The reply contains three positions and the
  next stage.
- `{` and `}` enclose the latest review per model and any missing required
  reviewers. The reply contains the review state and required answer count.

See [the wire adapter](src/streams.ts) for field order.

The original stage protocol also accepts six bits without a letter.

1. The large model passed.
2. The small model passed.
3. The small model started at or after the large model finished.
4. The Playwright replay passed with database verification.
5. The replay started at or after the small model finished.
6. This scenario requires replay.

Missing or invalid timestamps make the corresponding ordering check false.
For these untagged records the worker returns one line per record, either `large`, `small`, `playwright` or
`complete`. For example, `111001` requests replay and `111000` completes a visual
case. Exit 1 means an I/O failure. Exit 2 means malformed or truncated input.
Discard all replies from a failed batch.

## Compiler setup

TestPigeon builds from the [Rattle fork](https://github.com/theZenNana/rattle)
in a dedicated cache. It pins Anthropic's [stage 0 reference compiler](https://github.com/theZenNana/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/reference/stage0).
It produces an x86-64 Linux executable with AnTT. The build uses `--unproved`.
**No application safety or correctness proof has been checked.** This is an
experimental integration. The compiler runs offline in Bubblewrap. The resulting executable
runs in a second sandbox with just the binary and standard streams.

Use Linux x86-64 with AVX2, GNU tools, Bubblewrap with user namespaces, Git
with `clone --revision`, Rustup and a private build cache. Plan for at least 32 GiB
of RAM. Reduce parallelism with `make JOBS=4 compare` on smaller machines.
Do not share the upstream build directory with other builds. Fetching the
sources, Rust toolchain and Cargo dependencies requires network access.

```sh
export RATTLE="$HOME/.cache/testpigeon/rattle-fork"
git clone --depth=1 --revision=3237c1496bb7566637d2bacf51c67d8c984d4e56 https://github.com/theZenNana/rattle.git "$RATTLE"
(cd "$RATTLE/antt" && rustup target add x86_64-unknown-linux-musl)
(
  set -euo pipefail
  cd "$RATTLE/rattle"
  source bootstrap/steps.sh
  build_antt --config profile.release.lto=false --config profile.release.codegen-units=16
)
make compare
```

If you already have this checkout and its matching AnTT executable, set
`RATTLE` and optionally `ANTT` to their absolute paths. The executable is
`build/core`. Each compilation gets a fresh `build/work.*` directory because
stage 0 reuses intermediate files without checking for source changes.
The build directory stays outside Git. Compare the rebuilt executable with
`native/linux-x64/core` before updating the distribution.

## License

The original TestPigeon code is available under the [MIT License](LICENSE).
The bundled Linux worker includes Rattle library code. Its upstream licenses
and notices are listed in [NOTICE](NOTICE). Dependencies keep their own licenses.
