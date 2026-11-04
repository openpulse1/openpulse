---
name: openpulse-handoff-prompts
description: Write a task prompt for the OpenPulse reviewer/executor or a continuation for a new session, and handle approvals between the founder, the chief engineer and the reviewer. Use whenever work is handed to another agent or session, or when deciding whether something counts as approval.
---

# Handoff Prompts and Approvals

## Roles
- Lunga (founder, only tester) decides, approves, and owns final product testing and
  acceptance; engineers still run the authorized offline and rehearsal checks.
- Chief engineer: designs and builds the complex engineering, writes prompts, reviews
  results against evidence.
- Reviewer/executor: independent review of code and evidence at gates; runs long gated
  production steps when asked. Either may run ops scripts (openpulse-azure-ops).

## Prompt format (the founder pastes it into a terminal)
- One block between `⬇️ COPY FROM HERE ⬇️` and `⬆️ COPY TO HERE ⬆️`, in a fenced code block.
- Every line ≤44 characters (the founder's terminal truncates longer lines).
- Last line exactly `LAST LINE: END OF PROMPT`.
- Contents: role and read-only/write scope; files to read; facts that must hold; the exact
  checks; output path under `~/openpulse-evidence/<topic-YYYYMMDD>/` with `SHA256SUMS`;
  stop condition ("then stop and wait").
- Name every file and skill explicitly; forbid template placeholders in the output.
- Don't launch a conflicting task against an active owner or overlapping files; relay
  other workers' tasks through Lunga and never contact or launch another worker without
  his permission. Status questions and compatible clarifications are fine.
- No prompt files in the repository; prompts live in the conversation.

## What counts as approval
Lunga's explicit authorization for the exact named action and scope: "commit it",
"start", "push", "yes" to a named action, or an explicit instruction to implement an
approved plan. Not approval: a pasted report, an advisor's or reviewer's recommendation, a
design approved in principle, or an earlier approval for a different step. "Continue"
resumes work already authorized; it does not authorize a new commit, push, production
change, IAM action or paid call. Keep an exact-action approval across compatible steering;
ask again only for a new gated action or a material change of scope.

## Reading results
Check each report against the code and evidence it cites, not just its verdict. When a
failure looks load-related, re-run that offline check alone and sequentially (parallel load
caused false timeouts on 4 Nov), keeping the original failure. Never replay live reads,
paid calls, production writes or guarded captures just to decide whether a failure is
real. Record disagreements and the deciding evidence in the evidence folder.
