# 🤖 QQ Bot → Claude Code Bridge

通过 QQ 消息远程操作 Claude Code。发一条 QQ 消息，Claude Code 帮你写代码、生成合同、分析数据。

## 效果

```
你在 QQ 发: "帮我生成一份保密协议 Word，发邮箱"
       ↓
Claude Code 起草内容 → 去AI味 → 生成 .docx → 发到你 QQ 邮箱
       ↓
你收到: 📧 保密协议.docx 已发送
```

## 功能

- 🔌 **QQ 官方 API** — WebSocket 长连接，无需修改 QQ 客户端
- 🧠 **Claude Code CLI** — 完整 AI 能力，代码/文案/分析/搜索
- 📄 **文件生成** — .docx / .xlsx / .pptx / .pdf 自动生成
- 📧 **邮件发送** — QQ 邮箱 SMTP，文件直接附件发送
- 🌐 **HTTP 文件服务器** — 局域网/Tailscale 内下载文件
- 🛡️ **PID 锁** — 防止多实例
- 🔄 **指数退避重连** — 网络抖动自动恢复

## 快速开始

### 1. 前提条件

- **Node.js** >= 18
- **Claude Code** CLI 已安装（`claude` 命令可用）
- **QQ 开放平台** Bot 凭证（在 [q.qq.com](https://q.qq.com) 创建）

### 2. 安装

```bash
git clone https://github.com/your/qqbot-claude.git
cd qqbot-claude
npm install
```

### 3. 配置

```bash
# 复制配置模板
cp .env.example .env

# 编辑 .env 填入你的配置
```

**必填项：**

```ini
# QQ Bot 凭证（q.qq.com 获取）
QQ_APP_ID=你的AppID
QQ_APP_SECRET=你的AppSecret

# 邮件发送（mail.qq.com → 设置 → 账户 → SMTP）
SMTP_USER=你的QQ邮箱@qq.com
SMTP_PASS=你的SMTP授权码
SMTP_TO=接收文件的邮箱@qq.com
```

### 4. 启动

```bash
npm start
```

看到 `WebSocket connected!` 表示上线。

### 5. 使用

在手机 QQ 搜索你的 Bot → 发消息：

| 命令 | 功能 |
|------|------|
| `帮我写一个 Python 爬虫` | 直接发任务 |
| `/ping` | 测试连通 |
| `/status` | 查看状态 |
| `/files` | 文件列表 |
| `停` | 终止当前任务 |

## 配置项说明

| 变量 | 必填 | 说明 |
|------|------|------|
| `QQ_APP_ID` | ✅ | QQ Bot AppID |
| `QQ_APP_SECRET` | ✅ | QQ Bot AppSecret |
| `QQ_WHITELIST` | ❌ | 白名单 QQ 号，逗号分隔 |
| `SMTP_USER` | ✅ | QQ 邮箱地址 |
| `SMTP_PASS` | ✅ | SMTP 授权码（非 QQ 密码） |
| `SMTP_TO` | ✅ | 接收文件的邮箱 |
| `CLAUDE_WORK_DIR` | ❌ | Claude 工作目录，默认当前目录 |
| `CLAUDE_TIMEOUT` | ❌ | 超时（毫秒），默认 600000 |
| `CLAUDE_MAX_BUDGET` | ❌ | 单次最大花费（美元），默认 2 |
| `FILE_SERVER_PORT` | ❌ | 文件服务器端口，默认 8848 |
| `HEALTH_PORT` | ❌ | 健康检查端口，默认 3457 |

## 架构

```
手机 QQ
   │
   ▼
QQ 服务器 ──WebSocket──▶ bot-server.js
                            │
                    claude -p "你的消息"
                            │
                   ┌────────┼────────┐
                   ▼        ▼        ▼
              纯文本回复  .docx生成  .xlsx生成
                   │        │        │
                   └────────┼────────┘
                            ▼
                    QQ 消息 / 邮件附件
```

## 常见问题

**Q: QQ 提示 Bot 不在线？**
检查 `curl http://127.0.0.1:3457/health` 是否返回 `botOnline: true`

**Q: 收不到邮件？**
确认 SMTP 授权码正确（是授权码不是 QQ 密码），检查垃圾箱

**Q: Claude 执行超时？**
复杂任务（生成合同等）可能需要 3-5 分钟，增加 `CLAUDE_TIMEOUT`

**Q: 文件下载地址访问不了？**
HTTP 文件服务器需要手机与电脑在同一网络，或用 Tailscale

## License

MIT
