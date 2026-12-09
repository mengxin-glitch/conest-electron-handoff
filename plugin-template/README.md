# 插件模板

复制整个目录，改 `plugin.json` 里的 `id` 和 `name`，再改 `index.js` 里的逻辑，就是一个新插件。

```text
plugin-template/
  plugin.json   清单：id、名字、接口版本、能力
  index.js      入口：export default (api) => ({run(method, args) {...}})
```

规则见 [插件接口](../docs/guides/PLUGIN-API.md)。三条最要紧的：

1. 插件不直接写任何东西，只返回 `actions`，由核心校验后执行。
2. 没有文件、网络、数据库权限。
3. 一次最多 5 条动作。

`hi` 什么都不做，`touch` 会碰屋里的第一件东西——跑通这两个，再往上加自己的玩法。
