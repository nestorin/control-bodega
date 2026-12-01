# Mycelium Codex Integration Policy

This directory is the Codex integration boundary for the project-local
Mycelium slice. It must remain isolated from Claude Code configuration,
unrelated skills, unrelated MCP servers, and application source code.

## Quick path

1. Discover the repo-local skills with `/skills`.
2. Invoke `$mycelium-journal`, `$mycelium-capture`,
   `$mycelium-patterns`, or `$mycelium-status`.
3. Run `bash .mycelium-codex/scripts/verify.sh` after integration changes.

Arbitrary custom slash commands such as `/journal` are not supplied by this
integration. Do not emulate a native slash command or claim that one exists.

## Isolation and naming

- Use only the `mycelium-*` skill names and the
  `mycelium-ai-brain-starter-codex` manifest name.
- Keep runtime code, tests, vendor snapshots, and documentation under this
  directory. Do not copy files into `~/.claude/` or `~/.codex/`.
- Do not register or enable a companion MCP implicitly. The catalog and vendor
  snapshots are review inputs only.
- Do not overwrite the root `AGENTS.md`, `CLAUDE.md`, application files, or
  another skill's directory.

## Brain Core boundary

`.mycelium-codex/tools/brain.py` is the current Brain Core. It supports:

- `init` — create the local vault structure and state file;
- `status` — report initialization and entry counts;
- `journal` — atomically write a journal entry;
- `capture` — atomically write an idea, decision, insight, or follow-up;
- `patterns` — count valid frontmatter and list malformed entries.

The Core is local, standard-library-only, and network-free. It rejects empty
content, malformed required metadata, and paths that escape the configured
vault. `MYCELIUM_BRAIN_ROOT` may point to an explicit absolute private vault.

## Hooks

- `.codex/config.toml` registers only `SessionStart` and `SessionEnd`.
- `hooks.py` may initialize or report the vault, but must not modify source
  code, install software, call external services, or write global config.
- Codex may require a one-time human review/trust decision for hooks. Never
  bypass that review.
- `PreToolUse` validation, semantic drift detection, decision-outcome scans,
  and full session-close cascades are **not implemented** in this slice.
  Do not describe them as active protections.

## Skills and output contract

- Skills must call the deterministic Core for writes and report its JSON result.
- Ask for missing title/body before invoking a write operation.
- Report exact file paths and distinguish local persistence from external sync.
- Never invent semantic patterns from structural counts alone.
- If the Core returns an error, stop and surface the error; do not retry with a
  different path or silently downgrade validation.

## Vendor and MCP policy

- `.mycelium-codex/vendor/` contains pinned local reference sources only.
- `.mycelium-codex/vendor-manifest.json` is the inventory and records that no
  authentication was attempted and no global configuration was changed.
- Any future MCP enablement requires an explicit provider, auth scope, write
  policy, and verification plan. It must be a separate change from the local
  Brain Core.

## Verification gate

Before reporting this integration as healthy:

- validate `.codex-plugin/plugin.json` and `.mycelium-codex/mcp-catalog.json`;
- parse `.codex/config.toml` with a TOML parser;
- run `.mycelium-codex/scripts/verify.sh`;
- run `git diff --check`;
- confirm no global Codex/Claude configuration changed.
