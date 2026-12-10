# AgentDeck

Formerly OmniView. Cross-worktree **command center** for [Orca](https://github.com/stablyai/orca).

Orca’s native splits stay inside one worktree. AgentDeck mosaics up to **16** live terminals, agent chats, and bots from this computer **and every paired Orca server** into saved **sessions** you can switch between.

## Install

### From URL (GitHub)

In Orca → **Settings → Plugins → Install from URL**:

```text
https://github.com/AlexHiesch/orca-omniview
```

Or add the community catalog once (`https://github.com/stablyai/orca-community-plugins.git`, ref `main`), then search for **AgentDeck**.

### From zip / local folder

1. Orca **≥ 1.4.291**
2. Settings → Plugins → add this folder (or a release zip) as a development / local plugin
3. Approve capabilities
4. Open **AgentDeck** from the right sidebar

## Use

- **Sessions** — New / Duplicate / Rename / Delete; switch with the chips under the toolbar. Each session is its own mosaic and auto-saves.
- **+ / −** — add or remove panes one by one (optional 2×2 / 3×3 / 4×4 snaps)
- **Fleet rail** — Agents / Bots / Terms (empty workspaces are omitted — nothing to bind); Local / Remote filters; drag onto a pane or double-click. The chips under the heading show which servers answered, and how many `orca` CLI processes AgentDeck started in the last minute.
- **Multi-select** — click, shift-click, ⌘/Ctrl-click, or checkboxes → **Color selected**
- **Compose** — ❯ prompt + Enter sends into the live terminal or chat. Unsent text and the per-pane history survive closing the panel.
- **↗** — soft-focus the real terminal, or open the chat in Orca (keeps AgentDeck open)

### What a pane can show

| Surface | Pane shows | Typing sends |
| --- | --- | --- |
| Terminal, or an agent running in one | the terminal screen | keystrokes into that terminal |
| Agent started as a **chat** (no terminal) | the conversation, with tool calls | a message into that chat |
| **Bot** | the bot's Home Chat | a message to the bot, as you |

Surfaces on a paired server are tagged with the server's name and work the same way.

Icons are Orca's own: the harness mark for each agent, and the picture you gave a bot. Orca only exposes bot pictures for bots on this computer, so a bot on a paired server shows its initial.

### How it stays light

- Terminals on this computer are read through Orca's in-process plugin API. An idle terminal costs nothing.
- Everything else — paired servers, chats, bots — needs the `orca` CLI, and each call starts a process. AgentDeck queues those calls, re-reads a pane only when it changed or is due, and backs off on idle panes.
- Nothing is read while the panel is hidden.
- The fleet list and your boards are cached, so opening the panel and switching sessions paint from memory and refresh in the background.

To run with no CLI processes for local terminals at all, turn off **Prefer orca CLI --screen frames** in the plugin settings; panes then show the terminal's output stream instead of its rendered screen.

### When a worktree closes

Bindings are **kept** in the session. Panes mark as **stale**:

- `missing-terminal` — workspace still exists → rebind picker if sibling terminals remain
- `missing-workspace` — worktree gone → binding kept for reconnect if it returns; soft-match candidates when possible

A pane bound to a paired server, a chat, or a bot is only marked stale after that server has answered a scan — never because the server was briefly unreachable.

Clear a pane anytime; other sessions are untouched.

## Publish / community listing

Community plugins list automatically — no PR to `stablyai/orca-plugins`.

1. Public GitHub repo with `orca-plugin.json` at the root (this one)
2. Add the GitHub topic **`orca-plugin`**
3. Push a version tag: `git tag v1.5.0 && git push origin v1.5.0`
4. Check status: https://orca.dev/plugins/AlexHiesch/orca-omniview

## License

MIT. Agent and bot icons are Orca's, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
