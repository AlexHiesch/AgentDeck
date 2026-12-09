# OmniView

Cross-worktree **command center** for [Orca](https://github.com/stablyai/orca).

Orca’s native splits stay inside one worktree. OmniView mosaics up to **16** live terminals, agents, and bots from **every** local and remote host into saved **sessions** you can switch between.

## Install

### From URL (GitHub)

In Orca → **Settings → Plugins → Install from URL**:

```text
https://github.com/AlexHiesch/orca-omniview
```

Or add the community catalog once (`https://github.com/stablyai/orca-community-plugins.git`, ref `main`), then search for **OmniView**.

### From zip / local folder

1. Orca **≥ 1.4.291**
2. Settings → Plugins → add this folder (or a release zip) as a development / local plugin
3. Approve capabilities
4. Open **OmniView** from the right sidebar

## Use

- **Sessions** — New / Duplicate / Rename / Delete; switch with the chips under the toolbar. Each session is its own mosaic and auto-saves.
- **+ / −** — add or remove panes one by one (optional 2×2 / 3×3 / 4×4 snaps)
- **Fleet rail** — Agents / Bots / Terms only (empty workspaces are omitted — nothing to bind); Local / Remote filters; drag onto a pane
- **Multi-select** — click, shift-click, ⌘/Ctrl-click, or checkboxes → **Color selected**
- **Compose** — ❯ prompt + Enter sends into the live session
- **↗** — soft-focus the real terminal (keeps OmniView open)

### When a worktree closes

Bindings are **kept** in the session. Panes mark as **stale**:

- `missing-terminal` — workspace still exists → rebind picker if sibling terminals remain
- `missing-workspace` — worktree gone → binding kept for reconnect if it returns; soft-match candidates when possible

Clear a pane anytime; other sessions are untouched.

## Publish / community listing

Community plugins list automatically — no PR to `stablyai/orca-plugins`.

1. Public GitHub repo with `orca-plugin.json` at the root (this one)
2. Add the GitHub topic **`orca-plugin`**
3. Push a version tag: `git tag v1.3.4 && git push origin v1.3.4`
4. Check status: https://orca.dev/plugins/AlexHiesch/orca-omniview

## License

MIT
