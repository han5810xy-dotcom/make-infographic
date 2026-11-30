# 对话 → 知识结构

把一段 AI 对话整理成有出处的结构记录，再投影成主图、细节图和知识总览。每个结论都能回到原句，每条关系都保留方向，未回答的问题会进入缺口。

**本地生成 · 逐字取证 · 确定性排版 · 不需要 API key**

<img src="docs/assets/demo-main.png" width="720" alt="解释性深度错觉的知识结构主图" />

下载 [install.mjs](dist/install.mjs) 和 [make-infographic-2.1.2.zip](dist/make-infographic-2.1.2.zip)，放在同一个文件夹，然后运行：

```powershell
node install.mjs
```

在线查看：[交互结构](https://chat-to-infographic-ue17fe4mvg7.qoder.zone/structure.html) · [卡片库](https://chat-to-infographic-ue17fe4mvg7.qoder.zone/library.html) · [公开作品](https://chat-to-infographic-ue17fe4mvg7.qoder.zone/published.html)

> 内置 demo 使用固定作者稿和固定演示审计，可复现 8 条命题、4 条关系、3 条主干和 3 个视图。该审计不是独立人工评审。

## 三个入口

- **Qwen 浏览器扩展**：捕获当前可见会话与可见思考，统一成 Trace。
- **Qoder / DSH Skill**：选中一段对话，说「出图」。
- **粘贴或文件导入**：支持 Markdown、纯文本和常见 JSON 导出。

三条路都先保留完整 Trace，再进入同一条结构工作流。

## 工作流

1. 完整读取对话，保留轮次和说话者。
2. 拆成单条命题，每条附逐字证据。
3. 只在原句支持时建立关系，并保留方向。
4. 抽出 3 到 5 条主干；并列清单明确降级，不硬造骨架。
5. 根据拓扑选择流程图、树状图、矩阵、关联图、循环图或森林图。
6. 检查来源、方向、层级、节点数、缺口和多图一致性。
7. 输出主图、分支细节和知识总览。
8. 把正式结构同步到本机学习库。

模型负责写语义结构。程序负责校验、渲染、导出和记账。

## 从图到学习

每次正式出图都会同步到本机 `.knowledge/`。同一条命题在不同对话里保持同一个 `concept_id`，来源、证据和学习事件分别保存。

```bash
node scripts/learn.mjs due
node scripts/learn.mjs prompt <concept_id> --route explain
node scripts/learn.mjs answer <concept_id> --route explain --prompt-id <题目编号> --self-report without_looking --answer "自己的话"
node scripts/learn.mjs reveal <event_id>
node scripts/learn.mjs serve --port 5279
```

工作台先收回答，再揭示原命题与证据。它不自动判分，不生成“掌握率”。学习包可以完整导出并在另一台机器恢复。

## Qoder 插件

[下载对话知识结构插件 0.2.0](dist/qoder-plugin-conversation-turns-0.2.0.zip)。插件在侧边栏显示当前工作目录最新的知识结构，可切换主图、细节和总览；没有知识结构时兼容旧转弯图。

## 当前验收

- 50 段私有真实对话：471 条命题、28 条经核对关系、457 张图，HTML 降级 0。
- 关键结论覆盖率 91.3%，图种拓扑一致率 100%，多图编号与措辞错误 0。
- 安装包支持 CRC 校验、暂存安装和失败回滚。
- 学习回路覆盖跨会话身份、先提取后揭示、追加式作答、导出恢复和并发写入。

这些数字说明工程和结构链路通过验收，不证明学习效果。私有对话、学习答案和验收数据不进入公开包。真实 Qwen 登录态和人类专家复核仍需单独确认。

## 边界

- 命题超过 30 条时按主题拆分。
- 关系没有原句就删掉，并写进缺口。
- 主图不超过 7 个节点，细节图不超过 12 个。
- 校验失败时换视图、拆图或只出 HTML，不把失败产物报成成功。
- 使用本机 Edge 或 Chrome，不自动下载 Chromium。

## License

MIT，详见 [LICENSE](LICENSE)。
