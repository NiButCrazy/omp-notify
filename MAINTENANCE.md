# 本地维护说明

本目录源自 [zxbdzh/pi-notify](https://github.com/zxbdzh/pi-notify)，现作为 **omp（oh-my-pi）专属插件 omp-notify** 维护。

- 上游版本：`0.0.1`，同步自 `54012487ece7ce55c397936e53826dd0bd8c8253`
- 本版版本号：`0.1.1`

## 与上游的差异

1. `index.ts`：omp 没有 pi 的 `agent_settled` 事件，改为监听 `agent_end`；`willContinue` / `awaitingAsyncWork` 为真时跳过，避免把自动续跑或等待后台任务误报为完成。
2. `core.ts` + `index.ts`：Windows Toast 与 Windows Terminal 标题栏都无法渲染 Nerd Font 私用区字形。通知的标题/副标题/正文与终端标题展示前用 `stripPrivateUse()` 剥离 U+E000–U+F8FF、U+F0000–U+FFFFD、U+100000–U+10FFFD；点击聚焦映射的匹配 token 同步剥离，保持标题匹配可用。`session_info_changed` 时用剥离后的标题覆盖 omp 生成的带图标标题。
3. `package.json`：新增 `omp.extensions` 清单；版本号加 `-omp.N` 后缀；`test` 脚本改为 `node --test core.test.ts terminal-signals.test.ts`。
4. `core.ts` + `index.ts`：新增 `/notify mute forever`，配置以 `muteUntil: "forever"` 表示永久静音，`/notify status` 显示「是（永久）」，`/notify unmute` 解除。
5. `index.ts` + `notify-helper.ps1`：发送 Toast 时把缓存的窗口句柄传给 Helper，对仍属 `WindowsTerminal` 的来源窗口调用 `FlashWindowEx`（`FLASHW_ALL | FLASHW_TIMER`）持续闪烁任务栏按钮；`FLASHW_TIMERNOFG` 对 Windows Terminal 无效。独立后台进程在窗口成为前台或 8 秒后写入 `FLASHW_STOP`。闪烁失败不影响通知结果。
6. `notify-helper.ps1` 必须保存为 **UTF-8 with BOM**：文件含中文注释，Windows PowerShell 5.1 读取无 BOM 的 UTF-8 时会按 ANSI 解码，导致语法解析失败。
7. 项目更名为 `omp-notify`：URI 协议与注册表键改为 `omp-notify`，激活器类名、Toast Group、共享阻塞事件同步改名。旧的 `pi-notify` 协议注册需要先卸载，再运行 `/notify setup` 注册新协议。
8. `core.ts` + `index.ts`：通知标题前缀改为配置字段 `agentLabel`，默认 `Oh My Pi`，最长 40 字符；`/notify label <文本>` 修改、`/notify label reset` 恢复默认，`/notify status` 显示当前值。标题与正文模板不自动补空格，`agentLabel` 的首尾空白原样保留，需要分隔符时自行在标签末尾添加空格。
9. `core.ts` + `index.ts` + `notify-helper.ps1`：新增通知图片配置 `image`（本地路径或 http(s) URL）与 `imagePlacement`（`hero` / `logo`），`/notify image <路径|URL|clipboard> [hero|logo]` 设置、`/notify image off` 关闭。Helper 只接受存在的本地文件或 http(s) URL，本地路径转为 `file://` URI；图片无效时静默跳过，不影响通知。`/notify image clipboard` 通过 Helper 以 STA 读取剪贴板图片并保存为 `notify-runtime/notify-image.png`。
10. 配置与运行时目录从 `~/.pi/agent/` 迁到 `~/.omp/agent/`：`notify.json`、`notify-runtime/` 以及激活器读取路径同步修改；旧目录数据需手动迁移。
11. `core.ts` + `index.ts`：新增 `titleComplete` / `titleBlocked` / `titleIncomplete` 三个独立标题字段，设置后完整覆盖对应状态标题；未设置时回退到 `agentLabel` 拼接。`/notify title [complete|blocked|incomplete] [文本|reset]` 设置或查看，`/notify title reset` 恢复全部默认，`/notify status` 显示当前三个标题。
12. 项目元信息归属改为 NiButCrazy：包名 `omp-notify`，`repository` / `homepage` / `bugs` 指向 `NiButCrazy/omp-notify`，`author` 填本地作者；`LICENSE` 保留上游版权并追加本地作者版权。
13. 定位为 omp 专属插件：README / 设计文档 / 用户文案中的 Pi 描述改为 omp，package.json 移除 `pi` 扩展清单与 `pi-package` 关键词，仅保留 `omp` 清单；`@earendil-works/pi-coding-agent` 仅作为类型依赖保留。

除以上差异外，其余文件与上游一致。

## 安装与生效

omp 以链接方式加载本目录，修改后重启 omp 会话即可生效：

```powershell
omp plugin uninstall @zxbdzh/pi-notify
omp plugin uninstall @zxbdzh/omp-notify
omp plugin uninstall @nibutcrazy/omp-notify
omp plugin uninstall omp-notify
omp install E:\MyCode\Plugins\omp-notify
omp plugin list
```

首次安装后运行 `/notify setup` 注册 `omp-notify://` 协议；日常用 `/notify status`、`/notify test`、`/notify doctor` 验证。

## 测试

```powershell
npm test
```

## 同步上游

```powershell
git remote add upstream https://github.com/zxbdzh/pi-notify.git
git fetch upstream
git merge upstream/main
```

冲突预计只出现在 `index.ts` 的 `agent_end` 监听处和 `package.json` 的版本/清单字段，保留本地补丁即可。

## 已知限制

omp 内置没有 `rpiv:ask-user:*`、`subagent:*` 事件源，因此“等待输入 / 子代理阻塞”类通知在 omp 下不会触发；完成与未完成通知正常。
