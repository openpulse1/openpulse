# 2026-05-20 — OpenPulse Knowledge Base: Batch 2 Manifestos Completed

## Summary

Completed Batch 2 of the OpenPulse Knowledge Base ingestion work. This batch focused on smaller-to-medium 2024 party manifestos and retrieval reliability.

Batch 2 documents completed:

- DA 2024 Election Manifesto
- ActionSA 2024 Election Manifesto
- BOSA 2024 Election Manifesto
- Rise Mzansi 2024 Election Manifesto

Confirmed Supabase ingestion:

- DA 2024 Election Manifesto: 42 chunks
- ActionSA 2024 Election Manifesto: 148 chunks
- BOSA 2024 Election Manifesto: 25 chunks
- Rise Mzansi 2024 Election Manifesto: 43 chunks

Current Knowledge Base total after Batch 2:

- 13 sources
- 578 chunks

## What Worked

The upload pipeline is now stable when the correct CRON_SECRET is loaded from Vercel using:

```bash
vercel env pull .env.local
```

After resetting the local environment variable from Vercel, the upload endpoint accepted the files correctly using:

```bash
-H "x-cron-secret: $CRON_SECRET"
```

Successful uploads:

- DA uploaded successfully with 53 pages and 42 chunks stored.
- BOSA uploaded successfully with 44 pages and 25 chunks stored.
- Rise Mzansi uploaded successfully with 68 pages and 43 chunks stored.
- ActionSA uploaded successfully after PDF repair, with 70 pages and 148 chunks stored.

## Problems Encountered

### 1. Broken local CRON_SECRET

Several uploads failed with HTTP/2 protocol errors and malformed request behavior. The problem was not the OpenPulse upload route. The local CRON_SECRET variable was malformed or corrupted in the shell.

Symptoms included:

```text
curl: (92) HTTP/2 stream 0 was not closed cleanly: PROTOCOL_ERROR
```

and:

```text
HTTP/1.1 400 Bad Request
curl: (56) OpenSSL SSL_read: unexpected eof while reading
```

Fix:

- Unset the local secret.
- Pulled fresh environment values from Vercel.
- Loaded CRON_SECRET cleanly from .env.local.

### 2. Shell paste corruption

A large shell function pasted directly into the terminal became corrupted, which malformed the curl request.

Fix:

- Switched to smaller, direct single-file upload commands.
- Avoided rerunning all files blindly.
- Verified each upload response.

### 3. ActionSA PDF failed first upload

The original ActionSA manifesto PDF returned HTTP 500 during upload.

Local checks showed:

```text
qpdf: operation succeeded with warnings
```

The PDF was readable but structurally imperfect.

Fix:

- Rebuilt the PDF using qpdf.
- Confirmed text extraction using pdftotext.
- Uploaded the repaired file successfully.

### 4. DA retrieval failed despite upload success

The DA manifesto was uploaded and present in Supabase, but PULSE returned:

```text
Insufficient OpenPulse context to answer this question.
```

Root cause:

- “DA” is a short two-letter acronym.
- The retrieval layer was not treating short party acronyms as strong source-title matches.
- ActionSA, BOSA, and Rise Mzansi worked because their names are more distinctive.

Fix implemented in:

```text
lib/knowledge/search.ts
```

Changes:

- Added deterministic party manifesto source alias mapping.
- Added support for short acronym retrieval when query context includes manifesto, policy, focus, or election terms.
- Added aliases for DA, ANC, EFF, MK, IFP, FF Plus, PA, UDM, ACDP, BOSA, ActionSA, Rise Mzansi, GOOD, and Al Jama-ah.
- Prepended matched manifesto chunks before generic vector results.
- Preserved document cap at 6 chunks.
- Preserved Constitution Chapter 9 retrieval behavior.
- Avoided changes to upload route, provider logic, middleware, dashboard, onboarding, RSS, YouTube, and Bluesky.

Checks run:

```bash
git diff --stat
git diff --check
npx tsc --noEmit
```

Security checks confirmed:

- No API keys added.
- No CRON_SECRET changes.
- No service-role exposure changes.
- No debug-route changes.

Commit:

```bash
git add lib/knowledge/search.ts
git commit -m "fix: improve short party acronym manifesto retrieval"
git push
```

## Retrieval Tests Passed

PULSE successfully answered the Batch 2 checks:

- What does the DA 2024 manifesto focus on?
- What does the ActionSA 2024 manifesto focus on?
- What does the BOSA 2024 manifesto focus on?
- What does the Rise Mzansi 2024 manifesto focus on?

Expected behavior confirmed:

- Correct source attribution.
- No “insufficient context” for uploaded manifestos.
- No live-news 48h limitation on static document questions.
- No mixing of party positions between manifestos.

## Current Status

Batch 2 is complete.

The Knowledge Base now includes:

- Core law and governance documents
- IEC election results
- SONA 2025
- Budget Speech 2026
- GNU Statement of Intent
- POPIA
- Constitution
- ACDP manifesto
- UDM manifesto
- DA manifesto
- ActionSA manifesto
- BOSA manifesto
- Rise Mzansi manifesto

The upload, chunking, embedding, retrieval, and PULSE answer path are working reliably for these documents.

## Next

Next phase: Batch 3 — large manifesto files.

Batch 3 documents:

- ANC 2024 Election Manifesto
- EFF 2024 Election Manifesto
- MK Party 2024 Election Manifesto
- IFP 2024 Election Manifesto
- Patriotic Alliance 2024 Election Manifesto
- FF Plus 2024 Election Manifesto
- GOOD 2024 Election Manifesto
- Al Jama-ah 2024 Election Manifesto

Before uploading Batch 3:

1. Confirm CRON_SECRET is loaded from Vercel, not manually pasted.
2. Run pdfinfo and qpdf --check on each large PDF.
3. Repair any PDF with qpdf warnings before upload.
4. Upload one file at a time.
5. Verify each source in Supabase after upload.
6. Test PULSE after each group, not only at the end.

After Batch 3:

1. Upload commissions/reports batch.
2. Upload Stats SA batch separately.
3. Add API event tables.
4. Add analyst_memory.
5. Add context router.
6. Add source-constrained web/API search.
7. Add entity memory for people, parties, institutions, municipalities, and provinces.
