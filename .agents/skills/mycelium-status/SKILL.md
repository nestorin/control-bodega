---
name: mycelium-status
description: Show the health and entry counts of the isolated project-local Mycelium vault.
---

Use this skill when the user asks whether the Mycelium Codex slice is installed
or healthy. Run:

```bash
python3 .mycelium-codex/tools/brain.py status
```

Report the JSON result exactly and distinguish an uninitialized vault from a
runtime error.
