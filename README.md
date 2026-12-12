# dsh-session-manager-enhanced

**DSH Web 的会话管理增强版。** 把所有工作区的会话集中到一处，批量移动、归档、删除、导出与导入，并救援会话输入框里还没发出去的草稿。

**An enhanced session manager for the DSH Web UI.** Manage every session across workspaces in one place: move, archive, delete, export and import in bulk, and rescue composer drafts that were never sent.

---

## 状态 / Status

- 当前版本：`0.1.0`
- 宿主声明：`>=0.2.3-alpha.2 <0.4.0-0`（`engines.dsh`）
- 运行环境：DSH Web 界面（`dsh web` 或 Desktop）

0.1.0 已实现下方列出的全部能力；仓库不承诺尚未实现的行为。

Version 0.1.0 implements everything listed below.

## 功能 / Features

### 侧栏固定入口 / Pinned sidebar entry

左侧栏底部固定一个图标入口，点开即进入管理页，不随当前会话变化。

### 会话页 / Sessions

- 跨工作区列出所有会话，显示标题、所属工作区、大小与创建时间。
- **无标题会话**显示为“无标题会话 · 会话 ID 后 8 位”，不再被藏起来。
- 搜索标题、会话 ID 或路径；按工作区筛选；可显示/隐藏已归档会话。
- **多选、全选、取消全选**：勾选后一次处理多个会话。
- **移动**：移动到另一个工作区（下拉选择），或填写其他已存在路径。
- **归档 / 取消归档**：批量执行，立即生效。
- **删除**：二次确认弹窗列出行将删除的会话，可同时清除浏览器里的草稿；删除不可撤销。
- **导出**：打包为 `.zip`（Windows 默认）或 `.tar.gz`（Linux/macOS 默认），可附带浏览器草稿；包含会话日志、附件与清单。
- **导入**：选择压缩包并还原到指定工作区；自动识别 `.zip`、`.tar.gz`、`.tgz`，会话 ID 冲突时生成新 ID，包里的草稿会写回浏览器（已有内容的不覆盖）。
- 双击一行打开会话，或点行尾“打开”。
- **运行中的会话**被锁定：不能移动、归档、删除或导出备份。

### 右键菜单 / Context menus

- **会话行右侧 … / 右键**：移动到另一工作区…、备份会话、删除会话…；归档/取消归档仍使用 DSH 原生菜单项。
- **工作区右侧 … / 右键**：导入会话…，直接把压缩包还原到该工作区。

### 草稿救援 / Draft rescue

“草稿救援”标签页读取浏览器 `localStorage` 中 `dsh.conversation.*` 的草稿（包括无标题、已归档甚至会话已不存在的输入框内容），可以：

- 打开对应会话；
- 把草稿恢复成一个新会话；
- 复制到剪贴板；
- 删除草稿。

## 环境需求 / Requirements

- DeepSeek Harness `>=0.2.3-alpha.2 <0.4.0-0`
- DSH Web 界面（`dsh web` 或 Desktop）

## 安装 / Install

从本目录安装：

```sh
dsh plugin add "<本目录绝对路径>"
```

或在 **插件 / Plugin Manager → 添加插件 / 本地目录** 选择本目录，安装后刷新 Web 界面。

本地开发时使用 `link:` 安装，修改 `lib/client.js` 后客户端会热更新；修改 `lib/host.js` 或清单后，在 Plugin Manager 里禁用再启用本插件（或重新安装）以重载宿主端。

## 使用 / Usage

1. 打开左侧栏的**会话管理增强版**图标。
2. 在“会话”页筛选、勾选要处理的会话。
3. 用上方按钮批量移动 / 归档 / 导出 / 删除，或直接操作每一行的 `…` 菜单。
4. 在“草稿救援”页找回尚未发出的输入内容。

数据全部留在本机，插件不访问网络。

## 宿主 API / Host API

客户端通过宿主注册的同源路由调用，无需额外端口：

| 路由 | 作用 |
| --- | --- |
| `POST /api/session-manager-enhanced/list` | 会话、工作区、归档状态与标题快照 |
| `POST /api/session-manager-enhanced/move` | 批量移动会话到目标工作区 |
| `POST /api/session-manager-enhanced/archive` | 批量归档或取消归档 |
| `POST /api/session-manager-enhanced/delete` | 批量删除会话 |
| `POST /api/session-manager-enhanced/export` | 导出为 zip / tar.gz 附件 |
| `POST /api/session-manager-enhanced/import` | 从压缩包还原会话 |

批量接口返回 `results`，逐项给出 `ok` 或 `error.code / error.message`。

## 分类 / Category

- 插件目录分类：**会话与消息**（`category: session`）
- 目录条目：[docs/awesome-entry.yml](docs/awesome-entry.yml)

## 仓库结构 / Layout

```
package.json           清单：engines.dsh、dsh.bundle.patch、dsh.client、exports、files
cordis.patch.yml       bundle patch：插入插件行
lib/host.js            宿主端：会话定位、移动、归档、删除、导入导出路由
lib/archive.js         零依赖 zip / tar.gz 读写
lib/client.js          客户端：侧栏入口、管理页、弹窗与右键菜单
locale/{zh,en}.json    插件管理器显示的标题与描述
icon.svg               插件图标
assets/icon-180.png    目录卡片图标（位图）
test/                  编码/路径单元测试与宿主路由集成测试
docs/awesome-entry.yml 插件目录条目
```

## 开发 / Development

```sh
npm run check   # node --check lib/host.js lib/client.js
npm test        # node --test test/
```

## 限制 / Limits

- 运行中的会话不允许移动、归档、删除或导出，避免破坏正在写入的 Agent 状态。
- 删除会话只移除会话日志与索引记录，无法撤销；被多个会话共享的附件对象会保留。
- 导入只接受本插件导出的包格式（含 `manifest.json`），上限 1 GiB。

## 许可 / License

MIT
