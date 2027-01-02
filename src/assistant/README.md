# P-Spider 右侧助手

## 当前实现

- `AssistantDock.tsx` 管理入口、布局和来源选择。窗口宽度达到 1200 像素时并排显示，小窗口用抽屉。切页和收起保留本次对话，退出应用后不保存。
- `useAssistantSession.ts` 管理单个会话、草稿、分段回复和取消。新对话或切换来源会终止正在进行的请求，旧回调不再生效。
- 授权选择保存在本机 settings.json 的 assistantAccess。允许后复用已开启的收件目录，否则用独立的 assistant-inbox。外部客户端的实时访问和写入权限不受影响。新会话保留授权，撤销会结束当前连接。
- 图片菜单只把库 ID 和相对位置插入草稿。库外文件退回文件名，远程来源只保留主机名与路径。两种客户端的输入都为文本。

## Codex

- 选择 Codex 后启动短时 App Server 查询 model/list，发送时另建隔离会话。初始选择为 gpt-6.2-sol 和 low，切换模型时重置为 low，不支持低推理时需手选。每次发送都会核对可用组合并在 turn/start 指定模型和强度。选择保存在 P-Spider 的 localStorage 中，不改动本机 Codex 配置。只在确认 ChatGPT 登录以及 isolatedDynamicTools 和 ephemeral 都生效后才提交用户消息。缺少隔离支持时拒绝发送。
- 仅聊天时不注册工具。授权后用本机 Node 连接随包的 MCP 脚本，校验会话、轮次和工具名。真实模型测试默认跳过。

## DSH

Windows 优先从安装记录定位 DeepSeek Harness 桌面版自带的 CLI，也支持 PATH 中的 dsh。通过 dsh --profile acp 启动 ACP v1。默认 ACP 沿用本机 DSH 的 acp 配置。用户选择「桌面 ARK」后，通过临时 DSH_HOME 连接桌面配置中的 ARK 模型，由 DSH 读取原凭据。建会话后先核对模型，再提交消息。切换配置时关闭旧会话并保留草稿。授权后在 session/new 中挂载同一套 MCP 脚本。只接收当前会话的文本回复，拒绝额外的 ACP 权限请求。参考 [DSH ACP 文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md)。
