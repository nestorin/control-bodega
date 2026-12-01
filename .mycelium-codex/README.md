# Mycelium Codex slice

This directory is an isolated, project-local implementation of the small
Mycelium brain runtime used by Codex CLI. It does not install anything under
`~/.claude` or `~/.codex`, register global MCP servers, or overwrite other
skills.

## Activation

Codex discovers the skills from `.agents/skills/mycelium-*`. Use `/skills` to
inspect them, then invoke one directly with `$mycelium-journal`,
`$mycelium-capture`, `$mycelium-patterns`, or `$mycelium-status`.

`.codex-plugin/plugin.json` is the isolated packaging manifest. The current
CLI does not auto-register a repository marketplace in `codex plugin
marketplace list`; registering one would write global Codex state. This
project therefore keeps skill discovery repo-local and does not run
`codex plugin marketplace add` automatically.

Codex does not provide arbitrary user-defined slash commands such as
`/journal`; those names remain Claude Code commands. If a session treats
`/journal` as plain text, the corresponding Codex skill can be selected, but
`$mycelium-journal` is the deterministic invocation.

## Vault boundary

The default vault is `.mycelium/` in the repository and is intentionally
project-local. Override it for a private location with
`MYCELIUM_BRAIN_ROOT=/absolute/path`. The runtime rejects paths outside the
configured root and writes files atomically.

## Verification

```bash
bash .mycelium-codex/scripts/install.sh
python3 .mycelium-codex/tools/brain.py init
python3 .mycelium-codex/tools/brain.py status
python3 -m unittest discover -s .mycelium-codex/tests -v
```

The repository-local `.codex/config.toml` registers only `SessionStart` and
`SessionEnd` hooks for this namespace. Codex may ask you to review/trust those
hooks the first time; accept only after inspecting the commands. The
installer/verification helper only checks this repository-local surface; it
never mutates global Codex or Claude configuration.

## Independent vault bootstrap

Create a separate vault without touching the application repository:

```bash
bash .mycelium-codex/scripts/bootstrap-vault.sh
# or choose an explicit destination:
bash .mycelium-codex/scripts/bootstrap-vault.sh "$HOME/mi-segundo-cerebro"
```

The bootstrap validates `git`, `python3`, and `codex`, creates `00-inbox`,
`01-journal`, `02-projects`, `03-knowledge`, and `04-content`, copies only the
four namespaced Codex skills and Brain Core, and initializes the local vault.
It does not clone the upstream Claude repository, copy `CLAUDE.md`, install
global plugins/MCPs, or authenticate any connector. Vendor snapshots remain an
explicitly optional, separately reviewed concern.

Run the contract test from this repository:

```bash
bash .mycelium-codex/tests/test_bootstrap.sh
```

## Companion MCP catalog

`mcp-catalog.json` records the upstream repositories, pinned checkout commits,
authentication boundaries, and current status. The selected five repositories
are staged under `vendor/` for local review only; that directory is ignored by
Git so foreign source is not mixed into this application. No dependencies were
installed, no MCP was registered with Codex, and no account was authenticated.

Per-service setup is intentionally manual because each flow grants access to
private data: Google Workspace requires a Google OAuth client and consent;
WhatsApp requires device pairing; Slack requires workspace tokens; Linear
requires one personal access token per workspace; Investor Relations requires
local vault/CRM configuration. Follow each checkout's setup documentation and
register a server only after reviewing its command and data scope. Never place
tokens in this repository or in tracked configuration.

Codex's official curated equivalents for Slack, Linear, and Google Drive are
installed and enabled globally (`slack@openai-curated`, `linear@openai-curated`,
and `google-drive@openai-curated`, version `0722921d`). They are kept separate
from the requested Mycelium source checkouts and are not considered proof that
any account is connected; `codex mcp list` must show a fresh authenticated
status before using an account-backed integration.
