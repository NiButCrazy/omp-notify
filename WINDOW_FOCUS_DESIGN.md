# Toast 点击聚焦窗口状态设计

## 问题

现有激活脚本无条件调用 `SW_RESTORE`，导致已经最大化的 Windows Terminal 恢复为普通大小。当前会话没有会话名或项目名匹配 token 时，脚本还会按 Z 序回退，可能聚焦到另一个 Terminal 窗口；这容易被误认为窗口标题被改成“Windows PowerShell”。通知扩展自身不得修改 Terminal 标题。

## 已确认行为

1. 发送 Toast 时捕获发出通知的 Windows Terminal 顶层窗口句柄，并随会话映射保存。
2. 点击通知时优先使用该句柄；使用前必须确认窗口仍存在、可见且属于 `WindowsTerminal` 进程。
3. 句柄失效时才按会话名/项目名匹配标题；若会话映射文件不存在或无法解析，激活器直接失败，不允许退回到任意 Terminal 窗口并报告假成功。
4. 仅当目标窗口最小化时调用 `SW_RESTORE`；最大化和普通窗口不调用改变显示状态的 API。
5. 不调用任何修改窗口标题的 API，不创建窗口或标签页。
6. 聚焦成功仍以目标句柄实际成为前台窗口为准。
7. URI 协议通过 GUI 子系统的原生 `activate.exe` 激活器直接执行固定聚焦动作，点击链路完全不启动 PowerShell，避免创建 PowerShell 控制台、Terminal 窗口或标签页；激活器自身严格验证 URI。
8. 扩展调用 PowerShell Helper 前向当前 TTY 写入 `CSI 22;0t`，最后一个并发 Helper 结束后写入 `CSI 23;0t`。由于 Windows Terminal 对标题栈支持并不可靠，Helper 的 `finally` 还会通过 Pi 官方 `ctx.ui.setTitle` 按当前会话名和项目目录自动恢复 Pi 默认标题。
9. 扩展不发送底层 `OSC 0`，也不调用 Win32 `SetWindowText`；只通过 Pi 官方 `ctx.ui.setTitle` 设置当前未读结果标题。
10. 进入明确的人工阻塞状态并成功发送 Toast 后，只额外向 TTY 写入一次 BEL (`\x07`)。等待用户选择的标题/图标由现有提问插件负责，本扩展不再重复添加图标。
11. `agent_settled` 的完成或未完整结束 Toast 发送成功后，来源 Pi Tab 标题分别显示为 `✅ π - 会话名 - 项目` 或 `⚠️ π - 会话名 - 项目`，表示结果未读。图标不受 Terminal 窗口前台状态抑制，因为同一窗口内多个 Tab 共用 HWND，窗口级前台判断无法识别具体活动 Tab。
12. 用户提交下一条交互式输入时立即清除结果图标；`session_shutdown`、`/notify off` 和 `/notify repair-title` 也清除。Toast 未发送成功时不添加图标。
13. Windows Terminal 没有公开的活动 Tab HWND/API，因此不使用定时焦点猜测；结果图标以“下一次交互式输入即已读”为确定清除语义。
14. Toast 发送后，若记录了来源窗口句柄且该句柄仍属于 `WindowsTerminal` 进程，调用 `FlashWindowEx`（`FLASHW_ALL | FLASHW_TIMER`）持续闪烁任务栏按钮；`FLASHW_TIMERNOFG` 对 Windows Terminal 无效。独立后台进程在窗口成为前台或 8 秒后写入 `FLASHW_STOP`，窗口已在前台时不产生可见闪烁。闪烁失败不影响通知结果。

## 参考依据

`rpiv-mono/packages/rpiv-warp` 在 Warp 中通过 `OSC 777` 交给终端本身产生通知。Windows Terminal 不实现 Warp 专用 `OSC 777`，因此本扩展继续使用 Windows Toast；但采用 `rpiv-warp/warp-notify.ts` 的标题栈保护机制 `CSI 22;0t / CSI 23;0t`，并使用 Windows Terminal 支持的 BEL 触发终端注意状态。

## 数据流

`index.ts` 在 `session_start`、`agent_start` 和发送 Toast 前请求 Helper 的 `CaptureWindow` 动作，只有当前前台窗口属于 Windows Terminal 时才刷新缓存句柄。`writeSessionMap` 将缓存句柄写为十进制字符串 `windowHandle`。GUI 子系统的 `activate.exe` 读取并严格解析 URI 和句柄，再验证窗口仍可见且属于 `WindowsTerminal` 进程，将其作为第一选择。

## 验证

- PowerShell 5.1 AST 解析通过。
- 捕获动作只在当前前台窗口确为 Windows Terminal 时返回有效句柄。
- 通过 `activate.exe` 启动后，不产生 PowerShell 子进程，Windows Terminal 顶层窗口/标签页数量不增加。
- Helper 调用前设置一个测试标题，调用完成后标题按 Pi 当前会话默认格式自动恢复；并发调用只产生一对最外层 push/pop。
- 人工阻塞通知成功后恰好写入一次 BEL，不增加标题图标；完成、失败、去重事件和非 TTY 模式不写 BEL。
- 完成结果 Toast 成功后显示 `✅`，未完整结束 Toast 成功后显示 `⚠️`；不受 Terminal 窗口前台状态抑制。
- 下一次 `source: interactive` 的用户输入、shutdown/off/repair-title 会清除结果图标；Toast 未发送成功时不显示。
- 目标窗口不在前台时，Toast 发送后任务栏按钮闪烁，切回后停止；窗口已在前台时不闪。
- 闪烁调用失败时通知仍返回成功。
- Helper 在结果未读期间完成后仍恢复带当前结果图标的标题。
- 源码不包含 `OSC 0` 或 `SetWindowText`；兼容清理可移除旧版本遗留的 `❓` 前缀。
- 目标为最大化或普通窗口时，点击前后 `GetWindowPlacement.showCmd` 保持不变。
- 目标为最小化窗口时可恢复并成为前台。
- 激活后 `GetForegroundWindow()` 等于目标句柄。
- 脚本中不存在改标题调用。
