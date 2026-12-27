<div align="center">

# omp-notify

[中文](README.md)

**Windows system notifications for all local omp projects.** Click a notification to jump back to the exact Windows Terminal tab it came from.

<sub>// Toast notifications · Precise source-tab focus · Result icons · BEL alerts</sub>

<br />

![omp](https://img.shields.io/badge/omp-plugin-00f5ff)
![Windows](https://img.shields.io/badge/Windows-Toast%20notifications-0078d4?logo=windows&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-green)

</div>

---

## The problem

You switch away while the agent runs, and only discover on return that it finished long ago — or that it's stuck waiting for your input. omp-notify fires a Windows Toast at every key moment, and clicking it focuses the originating Terminal tab — never the wrong window.

## Features

- 🔔 **Toast notifications** — one notification layer shared by all local omp projects
- 🎯 **Precise focus** — a click focuses the originating Windows Terminal window first; falls back to session/project-name matching only when the handle is stale, and fails outright when it can't resolve (never jumps to the wrong window, never reports a false success)
- 🏷 **Result icons** — `✅` completed / `⚠️` incomplete; cleared by the next input or `/notify repair-title`
- 🔊 **BEL alert** — while waiting for input, an extra Terminal BEL after the Toast succeeds
- 💡 **Taskbar flash** — after the Toast, flashes the originating Terminal's taskbar button until the window is activated or 8 seconds pass (no flash when it is already in front)
- 🖼 **Toast image** — configure a local file or http(s) URL as the Toast hero image or app logo
- 🧹 **Clean** — never creates windows/tabs, never edits titles, never polls to guess focus; logs never record titles, bodies, paths or commands

## First-time setup

The extension never silently modifies the registry on load. Run in the omp TUI:

```text
/notify setup
```

After confirmation it registers a fixed action URI protocol under the current user's `HKCU\Software\Classes\omp-notify` and sends a test notification. After clicking the test notification, run:

```text
/notify doctor
```

Confirm that "click-focus verified" is "yes".

## Commands

```text
/notify status        /notify on          /notify off
/notify mute 30m      /notify mute 1h     /notify mute today
/notify mute forever
/notify label Oh My Pi
/notify title complete Oh My Pi 已完成
/notify image C:\pics\agent.png hero
/notify image clipboard hero
/notify unmute        /notify setup       /notify uninstall
/notify doctor        /notify test        /notify repair-title
```

By default only TUI mode sends notifications. Config: `~/.omp/agent/notify.json`; `agentLabel` controls the default titles and the fallback body text, default `Oh My Pi`, changeable with `/notify label <text>`. Each status title can be fully overridden via `titleComplete` / `titleBlocked` / `titleIncomplete`, or `/notify title complete|blocked|incomplete <text>`; unset titles fall back to `agentLabel`. The title template adds no separator space. The Toast image is controlled by `image` (a local path, an http(s) URL, or `/notify image clipboard` to save the clipboard image) and `imagePlacement` (`hero` or `logo`), off by default. Runtime mappings and minimal diagnostic logs: `~/.omp/agent/notify-runtime/`.

## How focus works

Before sending, the extension records the originating Windows Terminal window handle; on click it validates and focuses that handle first. The script only restores minimized windows. Success is measured by whether the target window really became foreground. Full design: [WINDOW_FOCUS_DESIGN.md](WINDOW_FOCUS_DESIGN.md).

## Install

From npm:

```bash
omp install omp-notify
```

Or pin a version:

```bash
omp install omp-notify@0.1.0
```

You can also install from a local path:

```bash
omp install <path-to-omp-notify>
```

Then restart the omp session.

## License

[MIT](./LICENSE)
