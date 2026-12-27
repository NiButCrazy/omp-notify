<div align="center">

# omp-notify

[English](README.en.md)

**面向本机所有 omp 项目的 Windows 系统通知。** 点一下通知，就跳回它来源的那个 Windows Terminal 标签。

<sub>// Toast 通知 · 精确聚焦来源标签 · 结果图标 · BEL 提醒</sub>

> omp 专属插件：维护说明见 [MAINTENANCE.md](./MAINTENANCE.md)。

<br />

![omp](https://img.shields.io/badge/omp-plugin-00f5ff)
![Windows](https://img.shields.io/badge/Windows-Toast%20notifications-0078d4?logo=windows&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-green)

</div>

---

## 它解决什么

跑 Agent 时你切去干别的，等回来才发现它早就结束了、或卡在等你输入。omp-notify 在每个关键节点弹 Windows Toast，点通知直接聚焦回来源的 Terminal 标签——不会跳错窗口。

## 功能

- 🔔 **Toast 通知** — 本机所有 omp 项目共用一套通知
- 🎯 **精确聚焦** — 点击通知优先聚焦来源 Windows Terminal 窗口；句柄失效才按会话名/项目名匹配，无法解析时直接失败，不跳错窗口、不报假成功
- 🏷 **结果图标** — 完成/未完整结束分别显示 `✅` / `⚠️`，下一条输入或 `/notify repair-title` 清除
- 🔊 **BEL 提醒** — 等待用户输入时，Toast 成功后额外发一次 Terminal BEL
- 💡 **任务栏闪烁** — Toast 发送后闪烁来源 Terminal 的任务栏按钮，切回窗口或 8 秒后停止（窗口已在前台时不闪）
- 🖼 **通知图片** — 可配置本地图片或 http(s) URL，作为 Toast 大图（hero）或应用图标（logo）
- 🧹 **干净** — 不创建窗口/标签、不改标题、不轮询猜焦点；日志不记录标题正文路径命令

## 首次安装

扩展不会在加载时静默修改注册表。在 omp TUI 中运行：

```text
/notify setup
```

确认后，扩展会在当前用户的 `HKCU\Software\Classes\omp-notify` 注册固定动作 URI 协议并发送测试通知。点击测试通知后运行：

```text
/notify doctor
```

确认「点击聚焦已验证」为「是」。

## 命令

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

默认仅 TUI 模式发送通知。配置在 `~/.omp/agent/notify.json`；`agentLabel` 控制默认标题与正文里的主体名称，默认 `Oh My Pi`，可用 `/notify label <文本>` 修改。三个状态标题也可分别用 `titleComplete` / `titleBlocked` / `titleIncomplete` 完整覆盖，或使用 `/notify title complete|blocked|incomplete <文本>`；未设置时回退到 `agentLabel` 拼接。标题模板不会自动补空格。通知图片由 `image`（本地路径、http(s) URL，或先用 `/notify image clipboard` 从剪贴板保存）与 `imagePlacement`（`hero` 大图 / `logo` 图标）控制，默认不显示。运行时映射与最小诊断日志在 `~/.omp/agent/notify-runtime/`。

## 聚焦实现

发送通知前记录来源 Windows Terminal 的窗口句柄，点击时优先验证并聚焦该句柄；脚本仅在窗口最小化时恢复，已最大化或普通窗口保持原尺寸；最终以目标窗口是否真的成为前台窗口作为验证结果。完整设计见 [WINDOW_FOCUS_DESIGN.md](WINDOW_FOCUS_DESIGN.md)。

## 安装

从 npm 安装：

```bash
omp install omp-notify
```

安装指定版本：

```bash
omp install omp-notify@0.1.1
```

也可以从本地路径安装：

```bash
omp install E:\MyCode\Plugins\omp-notify
```

安装后重启 omp 会话。

## 许可证

[MIT](./LICENSE)
