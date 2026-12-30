# v0.4.8-alpha.1

面向 DeepSeek Harness `0.4.1-alpha.1` 的预发布测试版，发布在 `alpha` 分支。功能基于稳定版 v0.4.8，并适配新版本的模式与会话合并流程。

## 更新内容

### 新增
- **适配 DSH 0.4.1-alpha.1**：支持旧「标准、PTC、极简、聊天、创造」会话继续对话，并可在管理器中正常合并。

### 修复
- **旧创造模式会话合并**：在新版本未自定义声明 `cordis` 时，旧创造会话按传统模式参与合并；不再提示预设不可用或丢失兼容的历史环境。
- **合并后无法打开新会话**：合并结果会立即在 DSH 中注册，可直接打开并继续聊天，不再出现未知会话错误。
- **占用中会话难以打开**：占用中的会话也提供明确的「打开」按钮，无需先释放；双击普通行内容或复选框区域同样可以打开。

### 优化
- 更新中英文 README、Development 与 alpha 发布说明，补充新版本模式变化、兼容边界和安装方式。

## 升级提示
- 这是供测试 DSH `0.4.1-alpha.1` 使用的 GitHub 预发布版本，仅发布在 `alpha` 分支的 GitHub Prerelease；不发布到 npm 或插件市场，不影响稳定版与 `latest`。
- 模式对应关系：旧标准 → 新传统模式；聊天模式不变（如需在选择器默认选用，请在设置中启用）；旧 PTC → 新智能体模式（默认）；旧极简仍可打开和合并，旧创造按传统模式处理，但新版本不可再新建这两种旧模式会话。
- 本版不转换会话数据格式。仅当未来 `minimal`、`cordis` 预设彻底从 DSH 代码中移除、新版本无法再打开旧会话时，再考虑在导出/导入、备份/还原中做兼容转换。仅支持默认 JSONL 会话存储后端。

## 安装
- 在 DSH 中：打开「插件页」 → 点击「添加插件」 → 选择本地 `dsh-session-manager-enhanced-0.4.8-alpha.1.tgz`。
- 在 PowerShell 通过 GitHub 预发布附件安装：
  ```sh
  dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.8-alpha.1/dsh-session-manager-enhanced-0.4.8-alpha.1.tgz
  ```
