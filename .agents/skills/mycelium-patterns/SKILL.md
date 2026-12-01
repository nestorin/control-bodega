---
name: mycelium-patterns
description: Inspect the isolated Mycelium vault and report entry counts and invalid frontmatter.
---

Use this skill when the user asks for patterns, a vault audit, or a summary of
captured knowledge. Run:

```bash
python3 .mycelium-codex/tools/brain.py patterns
```

Report `by_type` and every item in `invalid`. Do not invent semantic patterns
from counts alone.
