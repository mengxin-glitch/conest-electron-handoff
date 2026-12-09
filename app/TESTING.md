# 测试与质量检查入口

## 默认测试

在仓库根目录执行：

```powershell
Set-Location app
npm test
```

当前基线：962 项，957 通过，5 跳过，0 失败。

默认套件覆盖核心回合、记忆与撤回、家与房间、故事续稿、插件防护、只读模式、备份恢复、队列与预算、媒体输入（含内置 `sharp` GIF 分镜）。

## 代码规范与架构检查

```powershell
Set-Location app
npm run lint          # ESLint 静态检查
npm run arch:check    # dependency-cruiser 架构依赖边界检查
npm run format:check  # Prettier 格式检查
```

## 全量测试

```powershell
npm run test:all
```

## 历史兼容测试

```powershell
npm run test:legacy
```

这三份测试依赖历史打包快照 `app.asar` 与旧版 `source/core` 快照。当前工作树没有这些历史夹具，因此默认套件跳过它们；补齐夹具后再纳入默认。

## 规则

- 默认套件必须保持 0 失败。
- 新增测试先放进默认套件，再决定是否归入历史兼容。
- 测试临时目录统一通过 `test/test-temp.mjs`（底层 `fs.mkdtempSync(path.join(os.tmpdir(), ...))`）创建并退出自动清理，不写进 `reports/`。
