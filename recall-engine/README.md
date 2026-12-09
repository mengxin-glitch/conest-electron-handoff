# 本机中文语义召回

`recall-engine` 用固定版本的 BGE 中文小模型和 ONNX Runtime CPU 计算余弦相似度。模型、分词器、原生运行时都从本机文件读取，查询和候选只通过本机父子进程 IPC 传递。评分路径没有网络调用、下载、GPU 选择、遥测或正文日志。

## 运行与复跑

在项目根目录（包含 `app`、`recall-engine`）运行，Windows 实测宿主为 Node.js v22.23.3 x64。

```powershell
node .\recall-engine\self-test.mjs
```

当前目录已备好模型和依赖。若要在另一份同形目录恢复资源，使用 PowerShell、`curl.exe` 和 Node/npm。安装时可联网，评分时不需要网络。下面的命令已用 Windows 自带 PowerShell 验证，`RemoteSigned` 仅作用于这次启动的进程。

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\recall-engine\install.ps1
node .\recall-engine\self-test.mjs
```

恢复脚本只向 Hugging Face 获取固定修订的模型文件、向 npm 官方 Registry 获取锁定包。已校验的文件会跳过，单个模型请求最长 40 秒且零重试；错误和指纹不匹配均停止。npm 禁用安装脚本、审计、重试，依赖、缓存和临时目录限定在本目录。保留 `model/` 和 `node_modules/` 的完整副本即可离线迁移到兼容的宿主。ABI/架构不兼容时评分不可用。

## 接口与生命周期

```js
import { createRecallEmbedder } from './app/core/recall-embedding.mjs';

const embedder = createRecallEmbedder(projectRoot); // 同时包含 app 和 recall-engine 的目录
try {
  if (embedder.available) {
    const scores = await embedder.score('自行车轮胎没气怎么处理', [
      { id: 'fixture', version: 1, content: '单车爆胎后用补胎片修补内胎。' },
    ]);
    // scores 为 Map<id, number>，只返回本次候选中的分数
  }
} finally {
  await embedder.close();
}
```

- 调用方负责限定在整合演练档，完成记忆权限、角色和版本校验后再传候选。模块在第一条有效请求才启动进程，不自行读取档案或注册工具。
- `available` 初始代表本地资源存在，首次推理再验证模型三项 SHA-256 并初始化 CPU 执行器。缺文件、损坏、初始化失败、评分进程意外退出或主动关闭时，可用性为 `false`。重新安装后可创建新实例。Electron 宿主若关闭了 RunAsNode fuse，应允许调用方保留已有召回路径。
- `score(query, rows)` 最多取前 64 项。`id`、`version` 支持非空字符串或有限数值。跳过空文本及无效行；相同 ID 出现多次时保留最后一条有效行。输出余弦值在 `[-1, 1]`，相同句子通常接近 1。不同领域的绝对分数不宜直接视为置信度。
- 每段文本去首尾空白，先限制到 8192 个 UTF-16 代码单元，再取最多 192 个分词（含 `[CLS]`、`[SEP]`）。用 BGE 的 `[CLS]` 向量做 L2 归一化，查询和候选均不加指令前缀。候选独立编码以稳定量化行为。缓存最多 512 条进程内归一化向量，以 ID、版本及完整正文的哈希区分；退出时连同向量一并回收，不产生索引文件。
- 初始化、排队和评分共用单次期限，默认 8000 ms。调用方可用 `createRecallEmbedder(projectRoot, { timeoutMs: 500 })` 覆盖，范围是 1–30000 ms。最多 4 个在途请求；超限、空输入和推理失败以空 Map 回退。一个请求超时会终止共用评分进程，同时使所有挂起请求返回空 Map；回收后下一次请求可以懒加载重启。
- `close()` 立即将所有挂起请求置为空 Map，终止评分进程并返回等待子进程回收的 Promise。重复调用返回同一 Promise；关闭后始终不可用。仅在启用了该打分器的运行期复用实例，退出时关闭。分数用于在已验证候选中排序，得分不赋予记忆可见性。

## 来源、许可与指纹

- 模型是 [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5)（官方模型卡声明 MIT），上游提交 `7999e1d3359715c523056ef9478215996d62a620`。[Xenova 的公开 ONNX 转换](https://huggingface.co/Xenova/bge-small-zh-v1.5) 固定提交为 `75c43b069aac4d136ba6bc1122f995fedcfd2781`，转换仓库未单列许可证，卡片引用该 BAAI 上游。保留上游链接及 [FlagEmbedding 的 MIT 声明](LICENSE-FlagEmbedding.txt)。
- `model_quantized.onnx` 为 24,010,842 字节，SHA-256 `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc`，与 Hugging Face LFS 元数据一致。两个分词文件的 Git blob 与 BAAI 仓库相同，SHA-256 与 [ModelScope 上游镜像](https://modelscope.cn/models/BAAI/bge-small-zh-v1.5) 一致。完整验证值见 [模型清单](model-manifest.json)。
- [Microsoft onnxruntime-node 1.22.0](https://www.npmjs.com/package/onnxruntime-node/v/1.22.0) 为 MIT，[Hugging Face @huggingface/tokenizers 0.1.2](https://www.npmjs.com/package/@huggingface/tokenizers/v/0.1.2) 为 Apache-2.0。npm 包及传递依赖的发行源、许可证和 SHA-512 完整性值见 [依赖锁](package-lock.json)。
- 实测用的 Windows x64 `onnxruntime.dll` SHA-256 为 `ba2a8a791133d97d6a80da393815565709dd6936f457bc00d8ce4c707873e3a6`，`onnxruntime_binding.node` 为 `93ef9b1ad9d7297ea0a61e8c06d2d58c13df4a4e8b82acef63e454bd0feac0cb`。

## 合成数据实测

| 查询主题 | 同文 | 意图相符 | 同类干扰 | 无关文档 |
| --- | ---: | ---: | ---: | ---: |
| 单车补胎 | 1.0000 | 0.6101 | 0.3709 | 0.1657 |
| 豆沙浓稠 | 1.0000 | 0.5759 | 0.4398 | 0.3120 |
| 猫咪磨爪 | 1.0000 | 0.6422 | 0.5426 | 0.3750 |

一次 Windows x64 运行中，首组含冷启动 236 ms，64 个未缓存短候选 96 ms，64 个缓存命中 2 ms。脚本另检验了正文修改不误命中旧向量、64 项上限、缺包回退、100 ms 超时、排队取消和幂等关闭。耗时随宿主和文本变动。上述结果来自独立 Node 进程，桌面打包宿主需另验。
