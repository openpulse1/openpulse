---
name: openpulse-no-frontend
description: Protect OpenPulse visual scope during backend, reliability, security or exact-edit tasks touching frontend-adjacent code. Prevent incidental redesign without blocking explicitly requested UI or onboarding implementation.
---

# Visual Scope Guard

For non-design tasks, preserve layout, typography, colors, spacing, motion, copy
and shared tokens. Do not beautify a screen while repairing its API call.

Necessary nonvisual fixes such as removing a secret reference, correcting a
tenant-safe request or enforcing an authorized access flow may proceed in scope.
Check the visible flow for regressions without changing its appearance.

For an explicit UI request, use openpulse-ui-refresh for the named surface. This
guard does not veto that request or impose a new approval gate. Preserve unrelated
screens. Ask only when a necessary expansion materially changes scope or authority;
continue independent authorized work meanwhile.
