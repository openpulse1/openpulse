---
name: openpulse-ui-refresh
description: Implement explicitly requested OpenPulse UI refreshes, dashboard workflows or onboarding visuals using its dense intelligence-terminal design. Do not initiate redesign during backend fixes or roadmap discussion alone.
license: Complete terms in LICENSE.txt
---

# OpenPulse Interface Work

Read docs/roadmap-reference.md's design/experience sections and existing components
and --op-* tokens. The refresh direction is recorded; its scope and timing are not
a blanket instruction to redesign everything.

- Prioritize scanning, comparison and repeated work: tables, plain rows, hierarchy
  and functional navigation, not a generic news/chat dashboard.
- Preserve typography/tokens and light/dark themes. Align numerical data; do not
  import a novel display font or palette merely for distinction.
- Restrict accent color to active navigation, primary actions and real alerts.
  Prefer small status dots/plain text to pervasive colored pills.
- Avoid decorative left borders, nested cards, oversized radii, decorative gradients
  and needless motion. Never replace real data with mock capability claims.
- Use familiar icons with accessible names, visible focus, predictable controls,
  loading/empty/error states and stable layout under long content and updates.
- Party statements remain distinct from third-party sentiment. Onboarding
  preferences never bypass approval or tenant isolation.

Exercise keyboard/pointer workflows, populated/empty states, mobile/desktop widths,
both themes and overflow. Capture browser screenshots and inspect rendering, not
JSX alone. Check auth boundaries when API calls change. Use AGENTS.md checks/build
and a local server for production UI verification without deployment or paid calls.

For backend-only work use openpulse-no-frontend. Generic design guidance does not
justify replacing the established product language.
