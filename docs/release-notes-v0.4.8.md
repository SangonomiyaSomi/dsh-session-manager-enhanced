## 更新内容

### 新增与优化

- **运行时国际化升级（简体中文 / English）**：界面继续跟随 DSH 的「设置 → 通用 → 语言」。本轮修正语言解析：`zh*` 使用简体中文，`en*` 及其他 DSH 界面语言稳定回退英文，不再因浏览器语言把非中文 DSH 语言误切回中文。插件通过 DSH `locale` 服务的 `subscribe` 监听切换，更新渲染状态并立即刷新文案，无需重载 DSH；旧版没有订阅接口时仍兼容。
- **错误边界补齐本地化**：原先硬编码的“加载失败 / 重试”回退现已使用同一 `L(zh, en)` 助手，不再在英文界面出现中文报错壳。
- **插件元数据支持 DSH 全部 8 种内置语言**：在原有 `zh`、`en` 基础上新增 `ja`、`es`、`fr`、`de`、`ru`、`pt` 的 `meta.title` 与 `meta.description`，插件页、安装列表等原生界面会按当前 DSH 语言显示本地化标题与简介。运行时面板文案完整支持简体中文和英文，其他 DSH 语言回退英文。

### 文档重组

- **重写 README.md（中英双语，中文优先）**：现在只保留功能、功能截图、环境要求、构建与检查、安装方法；不再混入版本历史、宿主 API 或开发过程。中文部分在前且为主文档，英文部分在后并带语言链接。
- **新增 Development.md（中英双语，中文优先）**：迁入架构与仓库结构、本地开发/测试、i18n 维护约定、隔离验证与发布流程、兼容边界和完整版本记录。重构前的旧版 README 保存为 `docs/legacy-readme-v0.4.7.md`，历史发布说明仍保留在 `docs/`。
- **规范化测试入口**：`npm test` 改为 `node --test` 自动发现 `test/*.test.mjs`，不需要编译或额外依赖；继续保留 `npm run check` 语法检查。发布包显式包含 `Development.md` 与全部 locale 资源。

### 验证

- 系统 Node.js 26 与隔离运行时 Node.js 24 自动发现运行全部 **16 个测试文件、141 项通过、0 失败**。
- 新增 `test/i18n.test.mjs` 校验 8 份插件元数据标题与简介完整、标题各不相同、无零宽空格与 BOM、导出与打包清单包含 locale。
- 扩充 `test/client.test.mjs`：验证默认中文；模拟 DSH active locale 依次为 `en-US`、`ja-JP`、`pt-BR`、`zh-Hans-CN`，确认英文切换、其他语言稳定回退英文、中文标签兼容 `zh-Hans`/`_` 写法，以及订阅回调会更新 store 触发重渲染。
- `npm run check` 退出 0；最终候选包安装到隔离槽 `VENV\0.4.0`（DSH `0.4.0-rc.1`）与 `VENV\0.3.0`（DSH `0.3.0-rc.5`）核对版本、文件哈希、profile 依赖与加载配置，过程见交付说明。
- 用户已在真实 DSH 中实机验收通过：运行时中英文切换及新增界面本地化符合预期。

### 兼容与边界

- 功能与数据格式保持 v0.4.7：本轮不改变会话、工作区、同步归档或安全修复逻辑；DSH 0.3.x/0.4.x 兼容、JSONL-only 后端、停止/释放二次确认、合并与导入边界均不变。
- 新增的 6 份翻译仅覆盖插件管理器元数据，不代表运行时面板已完整翻译为这些语言；运行时完整支持仍为简体中文与英文，其他语言统一回退英文。
- 版本号 `0.4.8`；用户实机验收通过并授权发布。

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
