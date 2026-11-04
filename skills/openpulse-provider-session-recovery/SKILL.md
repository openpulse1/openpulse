---
name: openpulse-provider-session-recovery
description: Recover when a coding session's model provider or endpoint differs from its configuration, a saved session will not resume, approval routing fails, or an application model provider is being changed. Use to keep development-tool endpoints and PULSE's production endpoints strictly apart.
---

# Provider and Session Recovery

## Two separate worlds — never mix them
- **Development tools** (the coding sessions themselves): configured in each tool's own
  config (e.g. `~/.codex/config.toml`). Their models and keys are not OpenPulse's.
- **OpenPulse application**: PULSE and pipeline models configured in code and backend app
  settings (openpulse-cloud-spend-and-models). Fixing a tool's provider never touches
  application settings, and vice versa.
- A deleted or moved Foundry deployment can break whichever caller used it: list callers
  (code, app settings, tool configs) before deleting or moving any deployment.

## When a session misbehaves
1. Record what the session believes (model, provider, endpoint, API style) and what the
   config says; do not guess from error text alone.
2. Check the API style the endpoint expects (Responses vs chat completions; Foundry
   `/openai/v1` vs Decision-1's `/providers/microsoft/v1/systemone`). Mismatched styles
   produce misleading 400/404 errors.
3. Write a resumable checkpoint (task, state, evidence paths, next step) before changing
   configuration, so the work survives a restart.
4. Never bypass an approval mechanism to get unstuck; if approvals stop routing, stop and
   tell the founder.

## When the application provider changes
Treat it as a release: code change with tests through the real route and a mocked
provider (openpulse-agent-reliability), new key via Key Vault, backend release, then a
budgeted live check. The previous provider stays configured until the new one passes.

## October incidents and the recovery they require

These are dated local incidents, not a statement of today's active provider or permission to change it. Preserve the user's chosen model when asked to change only a provider, and preserve the current task's checkpoint and approval boundaries.

### 3 October 2026: the approval reviewer blocked the provider repair

In session 01a0f883-c165-7a72-8126-bb8b4b73f47c, I confirmed ChatGPT login while the coding configuration and auto reviewer still selected Azure. The Azure Responses route returned HTTP 404, 'The API deployment for this resource does not exist'. The provider-only configuration edit was rejected before execution, so the file remained unchanged. This was not a PULSE application-provider failure or a failed execution of the intended shell command.

On an explicitly authorized recovery, preserve the checkpoint and use a fresh process or resume the exact conversation with the intended provider override:

```bash
codex resume 01a0f883-c165-7a72-8126-bb8b4b73f47c -C /home/lunga/openpulse -c 'model_provider="openai"' --no-daemon
```

The October alternative was explicit human review with approvals_reviewer="user" in a process supporting that setting, without disabling approval or sandbox controls. Check the installed CLI/configuration support locally before using historical flags. If the automatic reviewer blocks the configuration write itself, report that it did not run and let Lunga apply the approved provider-only change or restart under the approved review route. Never use a bypass flag or repeat a blocked paid/production command to probe whether approval recovered.

### 10 October 2026: the default changed, but the saved session still selected Azure

In session 01a11acb-f561-7112-94a2-ecbbcfd510fb, I changed model_provider to openai while retaining ChatGPT login and model gpt-6-astra. I initially gave a plain resume command. Lunga reported 'it still says azure'; the default config showed OpenAI but the saved session header still recorded azure. The corrected resume instruction was:

```bash
codex resume 01a11acb-f561-7112-94a2-ecbbcfd510fb -c 'model_provider="openai"' --no-daemon
```

A config-file edit does not rewrite an already running or saved session's provider selection. Verify the resumed process's effective provider/model/endpoint and newly recorded startup/turn evidence; neither the default config alone nor the original historical session header proves the new process's route. Ingestion remained paused; resuming a conversation did not authorize resuming its production run.

### 25 October 2026: preserve gpt-6.1-sol while overriding azure_sol61

In session 01a1672b-56ed-7851-80e4-15eb5146d183, the saved session recorded azure_sol61. I changed only the default provider to openai, retained model gpt-6.1-sol, and created a private configuration backup. I verified the default change and explicitly reported that the saved session still recorded Azure. The resume instruction was:

```bash
codex resume 01a1672b-56ed-7851-80e4-15eb5146d183 -c 'model_provider="openai"' --no-daemon
```

Do not change the model to solve a provider-only request, and do not change OpenPulse's application credentials or endpoints. PULSE's chat-completions adapter and the coding tool's Responses/approval route are different clients even when they use the same cloud provider.

### Local evidence and stop conditions

Use python3 to inspect the requested conversation under /home/lunga/.codex/sessions and return its explicit session UUID; do not substitute --last for a named conversation. Read only needed metadata and sanitized routing fields. Never dump auth files, key values, raw environment or credential-bearing tool output. Retain original transcripts and compare protected evidence by SHA-256.

After an approved recovery, verify the effective saved-session provider as well as the default configuration. Revalidate the exact checkpoint before continuing the authorized task; an unfinished, paused or unaccepted production action remains in that state. A provider repair does not refresh expired approvals, widen production access, authorize paid checks or establish that an earlier rejected command ran. If verification cannot be completed, report which part is verified and stop the dependent action.
