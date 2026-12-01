---
name: mycelium-journal
description: Capture a first-person journal entry in the isolated project-local Mycelium vault.
---

Use this skill when the user asks to journal, reflect, or record a daily entry.
Ask for a title and body when either is missing. Then run:

```bash
python3 .mycelium-codex/tools/brain.py journal --title "<title>" --body "<body>"
```

Report the created path from the JSON result. Do not write outside `.mycelium/`
unless `MYCELIUM_BRAIN_ROOT` is explicitly set by the user.
