---
name: mycelium-capture
description: Save an idea, decision, insight, or action item in the isolated project-local Mycelium vault.
---

Use this skill when the user asks to capture an idea, decision, insight, or
follow-up. Ask for a title and body when either is missing. Then run:

```bash
python3 .mycelium-codex/tools/brain.py capture --title "<title>" --body "<body>"
```

Report the created path from the JSON result and never claim external sync.
