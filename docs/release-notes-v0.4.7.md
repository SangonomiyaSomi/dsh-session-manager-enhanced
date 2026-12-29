## 更新内容

### 修复

- **共享主目录工作区还原错配**：备份记录工作区身份；跨设备还原按归档记录匹配目标工作区，本机缺少对应工作区时创建独立工作区，不再并入同目录的其他工作区。
- **新建工作区夹带多余目录**：备份只保存工作区自身环境；读取旧备份时自动清洗污染清单，还原新建的工作区只恢复属于它自己的目录。

### 优化

- 下次备份会为旧索引补写工作区身份并修复旧清单，不重新打包未变化的会话；继续兼容 DSH 0.3。

## 升级提示

- 建议升级前完全退出 DSH，并备份 `.dsh/sessions`、`.dsh/storages` 与同步备份。
- 此前已还原到错误工作区的会话不会自动改写；可在管理器中移回正确工作区，或在确认备份完整后删除错归会话并用新版重新还原。具体说明见 `Development.md`。

## 安装

- 在 DSH 中：打开「插件页」 → 点击「添加插件」 → 键入 `dsh-session-manager-enhanced` → 点击「安装」
- 在 PowerShell 安装

  ```sh
  dsh plugin --profile <profile> add dsh-session-manager-enhanced
  ```

- 在 PowerShell 通过 GitHub source 安装

  ```sh
  dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.7/dsh-session-manager-enhanced-0.4.7.tgz
  ```
