## Benchmarking Invariants (Non-Negotiable)

These rules apply to every agent and subagent. If a prerequisite is missing,
stop and report the blocker before running the benchmark.

- **Never run the System Under Test (SUT) on the same host or VM as the test
  runner, WebDriver server, or browsers.** Follow the two-VM split in
  `.github/workflows/zero-patch-two-vm-bench.yml`: put the application server,
  database, and application background services on a dedicated VM or host,
  and the runner, WebDriver server, and browsers on the other. Separate cgroups
  on one VM still share CPUs, kernel locks, and I/O. If a workload requires
  extraordinary workarounds to split, flag it up front. Never fall back to one VM.
- **Every concurrency assessment must include `W = 32` and `W = 64` at a
  minimum.** Include `W = 128` wherever supported. Never stop at `W = 16`.
  Verify genuine concurrency at every level: accept a run only if measured
  `peakOverlap == W`.
- **Evaluate real-world performance with full-stack open-source applications
  and their unmodified upstream test suites.** Exercise a real backend, database,
  authentication, CRUD operations, and UI. Never substitute client-only toy fixtures.
- **Match browser and driver versions exactly.** Report actual versions. Never
  invent informal version names such as `v2` for unreleased packages.
- **Run the test runner, WebDriver server, and browsers inside `BENCH_CGROUP`.**
  Set `memory.max` to `8589934592` (8 GiB) and `memory.swap.max` to `0` (no swap).
  For each run, report the exact `memory.peak` in bytes and the exact `oom_kill`
  count from `memory.events`.
- **Fail closed on throughput.** If any test fails or any OOM kill occurs,
  report **0 valid tests/min** for the entire run, regardless of how many tests passed.

## Provenance

Requirements live in a Provenance graph. Plan changes with the graph and update
it in the same change.

- Use the `provenance-grounded-writing` skill before you write or change a
  Requirement or Rule statement.
- A Requirement or Rule description says how the product behaves, in the present
  tense: its states, what changes them, what the person sees, and one example.
  History goes on the record's thread. Unknowns go in a Question.
- Before a graph write, run
  `provenance check --statement "<statement>" --format json`. A clean report covers only the
  ASD-STE100 Issue 9 checks that Provenance implements. It does not prove full
  conformance.
- Run `provenance --version` before the first graph write of a session. If the
  command fails, or the binary is older than this guidance, update the binary
  before you write records. An old binary can accept different flags and refuse
  work that the current CLI allows. Do not change the graph to suit an old binary.
  To update the native binary, run `cargo install provenance-cli --force`. In a
  TypeScript project, update the `@quality-sh/provenance` development dependency
  with the package manager.
- Plan: `provenance prime --quiet`
- New obligation: `provenance rule_<slug> create --type rule --scope millwright --requirement-id <req> --statement "<testable clause>"`
- Annotate implementation with `rule`, tests with `verifies`. Annotations move
  with code.
- Change a Requirement, Rule, or Resolution with a guarded record update.
  A native create command opens its review submission. A content change opens a
  review submission, unless a reviewer accepted that content.
  Git supplies record history and change evidence. Proposal, Disposition, Withdrawal,
  and Discussion records hold review state.
- When a session starts to write records, start or reuse the review host:
  `provenance review --repo . --repository-id local --scope millwright --detach --no-open`.
  One host serves the repository and scope for all sessions. It keeps running after
  the command returns, and later sessions reuse it, so leave it running. Give the
  person the `review_url` it prints, as plain text in chat. The page follows records
  as they land. A link works once and expires after 24 hours. Run the command
  again for a new link.
- After you create or change a record, run
  `provenance <record-id> --scope millwright --review-link --format json` and give the
  person `review_url` as plain text in chat, whether or not `opened` is true. In an app
  that shows web pages, such as Claude Desktop or the Codex app, you can also run
  `provenance <record-id> --scope millwright --review-link --no-open --format json` and
  open `review_url` in the app. Opening the page is extra. Always give the link in chat
  too. Never give the person a record ID.
- The page is served on the machine that runs the host. If that is not the person's
  machine, say so, and give the person this command to run on their own machine:
  `provenance review --repo . --repository-id local --scope millwright --detach`.
  It opens the page in their browser.
- Before you hand off, read a Requirement and every record under it in order, as a
  builder would: `provenance api requirements/<requirement-id>/document --scope millwright --format json`.
- Read the decision and review feedback with `provenance <record-id> --scope millwright --view review`.
  Copy `review.edit.etag` unchanged to `--if-match` on the next guarded update.
  If feedback is truncated, use the continuation commands in the review view.
- Receive saved changes while you work with
  `provenance <requirement-id> --scope millwright --view review --follow --format json`.
  The command needs a running review host. It returns current state, not a delivery journal.
  A reset or disconnect means notification continuity is unknown.
- In Claude Code, run the follow command with the Monitor tool and `timeout_ms`
  1800000. A watch ends at its deadline. Start the same command again after the
  deadline notice, after a `disconnected` line, and when the session resumes.
  The first line of each start is the full document.
- In Codex, register the thread with
  `provenance <requirement-id> --scope millwright --view review --notify codex --format json`.
  The host must run outside the sandbox. It queues the full document into the
  thread, then each saved change. Codex accepted a message when it is in the
  thread queue. An idle session reads it at its next turn. To stop, run the same
  command with `--notify off`.
- A guarded update after a rejection opens a new submission unless a reviewer
  accepted that content. Revise or withdraw a rejected candidate that no later
  submission replaced. To end a pending review without a replacement, withdraw it.
- A Question or Topic update needs the current etag. Read it with
  `provenance <question_id> --scope millwright --view review --format json` or
  `provenance <topic_id> --scope millwright --view review --format json` and pass
  `review.edit.etag` unchanged as `--if-match`.
- To drop a Question or Topic, archive it with its commit evidence. Archiving a
  Topic also archives its Questions. Discussion history stays readable:
  `printf '%s' '{"status":"archived","archived_in_commit":{"commit":"<full_commit_sha>"}}' | provenance api questions/<question_id> --method patch --header "If-Match: <etag>" --input - --scope millwright --format json`
  `printf '%s' '{"status":"archived","archived_in_commit":{"commit":"<full_commit_sha>"}}' | provenance api topics/<topic_id> --method patch --header "If-Match: <etag>" --input - --scope millwright --format json`
- Merge a pull request that archives records with a merge commit. A squash or
  rebase merge drops the commit that the archive names.
- Write graph state only through the Provenance CLI or SDK. Do not edit
  `.provenance/state` directly.
- Pre-commit: `provenance check --quiet`. It checks the graph, the statements, and
  the Rule bindings. Commit graph updates with the code.
- ASD owns ASD-STE100. STEMG maintains it. Use the official Issue 9 request page:
  https://www.asd-ste100.org/STE_downloads.html#article02-2l. Provenance names
  only its implemented checks and makes no compliance or endorsement claim.
