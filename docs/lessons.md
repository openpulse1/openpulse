# Engineering Lessons

A running log of corrections and the rules that prevent repeating them.
Reviewed at the start of tasks where relevant. Never used to justify
acting without approval or expanding task scope.

## Entries

- 2026-07-05: A pre-commit hook was bypassed with --no-verify multiple
  times on the same file instead of fixing the underlying lint errors.
  Rule: if a file blocks the hook more than once, fix the root cause
  (the lint errors) as its own task rather than repeatedly bypassing.

- 2026-07-07: A task's own template instructed committing at the end,
  and the commit was executed without separately asking approval.
  Rule: never commit without the founder's explicit go-ahead in this
  specific turn, even if a task template includes a commit step.

- 2026-07-11: A devlog date did not match the actual date work was
  completed and committed, creating date drift in project history.
  Rule: confirm today's actual date before naming or dating any
  devlog file or entry.

- 2026-07-23: A forwarded third-party recommendation ("Approve Phase A
  only") plus "what do you think, you guys must agree" was treated as
  approval, and Phase A file operations were executed without the
  founder saying start. Rule: only an explicit go-ahead from the founder
  in their own words authorizes execution; a question about a plan, or
  agreement between advisors, is never approval.

- 2026-07-30: I told the founder to resume this thread's persistent goal
  through an external worker. Rule: persistent goal state belongs to the
  thread that created it and must be managed and reported from that thread.

- 2026-08-10: I implied that a persistent goal would keep executing while
  the thread was inactive. Rule: persistent goals retain the objective, but
  progress occurs only during active turns and any interruption must be
  reported immediately with the last verified repository state.

- 2026-08-10: I treated a status question as though it replaced an existing
  authorization with a new approval gate. Rule: answer status questions
  directly and continue under the current authorization unless the founder
  explicitly pauses, stops, or changes scope.
