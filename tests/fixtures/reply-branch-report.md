已在本地修完作者指出的 5 处问题，并按 **#3 → #4 → #5** 同步堆叠分支。昨天的 12 个文件原样保存在 `backup/2026-11-30-local-fixes` 的 `ed9ef0b`，两批修复均已单独整理。所有提交都留在本地。

### 分支和测试

| 分支 | 本层提交 | 改动 | 全套测试 |
|---|---|---|---:|
| #3 `pr/2-home-settings-model-sync` | `3d3ef6d`、`c07ecc4` | 冷恢复首次传入覆盖，失败接管保留原归属和票据，设置写入改用跨进程 SQLite 锁，按模型目录校验强度 | 65/65 |
| #4 `pr/3-usage-heatmap` | `cdd7394`、`695059b` | 普通 `resume` 保留用量基线和去重，同一轮的完成快照只算一次 | 68/68 |
| #5 `pr/4-readonly-update-check` | `1a0a56b` | 同步 #4，处理设置字段和测试的两处冲突，保留原有只读更新与打包行为 | 71/71 |
| `pr/fix-stale-daemon-lock` | `e447d6a` | Windows 自动回收死进程锁，防止旧版移走新版正在使用的锁 | 55/55 |
| `pr/fix-panel-connect` | `710abbe` | 从宿主对话上下文自动连接侧栏，支持草稿和 MCP 热重载恢复 | 72/72 |
| `local/codex-supervisor-install-20261201` | `ac3bb56` | 合成本机安装版 | 73/73 |

六个分支均通过 `agy plugin validate --strict`，#5 的 ZIP 解包后也通过严格校验。隔离的真实 app-server 对照确认，旧两步冷恢复仍是 `sol / high / 原目录`，新版首次恢复直接生效为 `astra / max / 新目录`。#4 的回归通过真实 Bridge 和 CLI 生成日志，确认原本会重复计入的 100 Token 最终仍是 100。设置锁使用 Node 内置 SQLite，文档最低版本已标明为 22.13，本机用 24.22.3 验证。 [#3 评审](https://github.com/example-org/codex-supervisor/pull/3#pullrequestreview-2) · [#4 评审](https://github.com/example-org/codex-supervisor/pull/4#pullrequestreview-3) · [#5 评审](https://github.com/example-org/codex-supervisor/pull/5#pullrequestreview-4) · [测试日志](C:/Users/Example/AppData/Local/Temp/supervisor-stack-20261201-example)

### 子代理审查

- **#3 四轮。** 第一轮修了默认模型、只改模型时的强度校验和锁测试的假竞争，并删掉不可达分支。第二轮修了清空强度还要查目录的问题。第三轮修了界面清除会话模型时选错继承模型的问题。第四轮通过。
- **#4、#5 各一轮。** #4 核对了日志顺序、同轮快照和统计值。#5 核对了两处冲突及父分支修复的保留情况。均通过。
- **Windows 锁四轮。** 第一轮发现旧版延迟重命名仍能移走新锁，并指出 POSIX 判定被连带改变。第二轮复现了读句柄未关闭时锁名仍被占用。第三轮实测强杀新版后可立即重启。第四轮复审通过，两个 Windows 回归均通过。 [Windows 文件删除语义](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntddk/ns-ntddk-_file_disposition_information_ex)
- **面板两轮，合成一轮。** 面板首轮修了重复使用同一张有效票据时无法重新聚焦的问题，并明确冷重启后需要恢复线程才能重建绑定。第二轮通过。合成审查确认合并只带入已审核的锁改动。

### 新 PR 建议与本机状态

两项都在当前 `upstream/main`（`83aa791`）复现了。死 PID 的锁会让 `codex-ctl panel` 启动失败。手动打开侧栏时，即使宿主请求带有对话 ID，上游也只返回提示文字，重载出错后还会清掉页面授权。建议 **Windows 锁先独立向 `main` 提 PR**。**面板修复等 #5 合并后再提**，它依赖堆叠分支提供的会话绑定、主页和相关工具。

本机安装版已同步 **12 个文件**，逐一核对 **38 个文件哈希一致**，严格校验通过。新启动的 MCP 进程已连上原 Bridge，实测能读取绑定线程、打开无归属草稿并拒绝跨对话票据。**Bridge PID `22172` 持续健康**。运行中的 Bridge 沿用已加载的代码，新的恢复、设置锁和启动锁逻辑会在它下一次正常启动时加载。
