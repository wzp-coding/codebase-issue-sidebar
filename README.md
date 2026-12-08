# Codebase Issue 侧栏 · 通用版

为 Codebase 仓库 Issue 列表、详情页和 Dashboard 添加侧栏，支持搜索和组合筛选。使用前需登录 Codebase，并拥有相应仓库的访问权限。

[从 Greasy Fork 安装](https://greasyfork.org/zh-CN/scripts/609723-codebase-issue-%E4%BE%A7%E6%A0%8F-%E9%80%9A%E7%94%A8%E7%89%88)

## 发布更新

1. 修改仓库根目录的 `codebase-issue-sidebar.user.js`。
2. 提升脚本头部的 `@version`，并同步修改界面显示用的 `SCRIPT_VERSION`。
3. 将提交推送或合并到 `master`。Greasy Fork 会通过 GitHub Webhook 同步到原安装页，无需重复投稿。

版本发布前可运行 `node --check codebase-issue-sidebar.user.js` 检查语法。
