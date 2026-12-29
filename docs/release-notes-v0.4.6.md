## 更新内容

### 修复

- **释放被占用的会话**：未运行但仍被进程占用、导致无法删除的会话会标记为“占用中”，支持二次确认后释放占用与写入句柄。
- **保留 Agent Teams 共享任务**：合并会话时把自有任务板重归属到新会话，合并后共享任务正常显示。
- **修复 DSH 0.4 多目录工作区移动**：按“工作区 + 目录”选择目标，支持同一工作区换目录与共享目录消歧，继续兼容 DSH 0.3。
- **级联迁移子智能体上下文**：移动根会话时一并迁移子智能体和侧聊上下文；再次移动已就位的根会话可补齐旧版遗留的上下文。

## 升级提示

- 建议先完全退出 DSH，并备份 `.dsh/sessions` 与 `.dsh/storages` 后再升级。
- 旧版遗留的子智能体上下文不会自动搬动；需要时请按 `Development.md` 的说明，再次把对应根会话移动到当前工作区和目录。

## 安装

- 在 DSH 中：打开「插件页」 → 点击「添加插件」 → 键入 `dsh-session-manager-enhanced` → 点击「安装」
- 在 PowerShell 安装
  ```sh
  dsh plugin --profile <profile> add dsh-session-manager-enhanced
  ```
- 在 PowerShell 通过 GitHub source 安装
  ```sh
  dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.6/dsh-session-manager-enhanced-0.4.6.tgz
  ```
