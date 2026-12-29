## 更新内容

### 新增

- **扩展插件元数据语言**：新增日语、西班牙语、法语、德语、俄语、葡萄牙语的插件标题与简介；运行时界面完整支持仍为简体中文与英文。
- **新增开发文档**：建立中英双语 `Development.md`，集中记录架构、开发与验证流程、兼容边界及详细版本说明。

### 优化

- **运行时国际化**：中英文文案跟随 DSH 实时切换；其他 DSH 界面语言统一回退英文，错误边界提示也完成本地化。
- **文档与测试入口**：README 重写为中英双语，仅保留功能、构建与安装；`npm test` 改为自动发现测试文件。

## 安装

- 在 DSH 中：打开「插件页」 → 点击「添加插件」 → 键入 `dsh-session-manager-enhanced` → 点击「安装」
- 在 PowerShell 安装

  ```sh
  dsh plugin --profile <profile> add dsh-session-manager-enhanced
  ```

- 在 PowerShell 通过 GitHub source 安装

  ```sh
  dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.8/dsh-session-manager-enhanced-0.4.8.tgz
  ```
