# mailsift（中文说明）

mailsift 统一监控你的所有 IMAP 邮箱，包括垃圾箱。它用你自己的规则和大模型判断每封新邮件，把重要的告诉你（飞书、Webhook 或手机通知），其余的汇总进每日日报。日常的活交给智能体，你来监督：接入的智能体会先看一眼重要邮件，不需要人处理的直接处理掉，在你允许的范围内归档、回复，需要人拿主意的连同理由转交给你。它做过的每件事你都看得到，它请求做的事由你拍板，你自己也照样可以在 mailsift 自带的邮件客户端里做所有这些事。

![mailsift 的网页（桌面）：左边是收件箱，有一个新验证码和两个智能体的请求；右边打开着一张账单，智能体正在先看](docs/images/web-desktop-zh.png)

> mailsift 会读取你的邮件，你发出令牌的每个智能体也会。智能体只能在你授权的范围内处理邮件，无法改动自己的授权，做的每件事都会连同它的理由记在它的名下。分类可能出错，智能体也可能出错，请继续以邮箱服务商那里的邮件为准。

English: [README.md](README.md)。详细文档在 [docs/](docs/) 目录，只有英文版。

## 主要功能

- **所有邮箱，包括垃圾箱。** 支持任意 IMAP 服务商和多个账号，Gmail、Outlook 通过 OAuth 接入。垃圾箱按服务商自动识别，和收件箱一样检查。
- **判断，而不只是过滤。** 先按你的发件人规则判定，其余交给大模型评为紧急、警告或一般，并附一句话摘要和理由。没配大模型或它出错时，由关键词规则兜底，邮件照常处理。
- **重要的及时告诉你。** 重要邮件一被发现就推送到飞书、Webhook 或你的手机，开启 IMAP IDLE 后几秒内就到；其余的等每日日报。
- **验证码一眼可见。** 验证码直接显示在飞书卡片里，在网页里则是一个点一下就复制的大号数字。验证码和登录链接都不会发给大模型，没有你的允许，智能体也看不到。
- **智能体打理邮箱。** 每个智能体有自己的令牌和八项授权（处理队列、整理邮箱、删除与垃圾邮件、发邮件、转交给你、修改规则、修改设置、查看验证码），每项都分“关”“先问我”“放手做”三档：放手做，它做的就算数；先问我，要等你点头；关，直接拒绝。新加的智能体默认是“助理”：处理队列、整理邮箱，发信、删除和改规则之前先问你。
- **先看时间。** 有智能体在线时，重要邮件会先压两分钟再通知你：这段时间里，智能体可以直接处理掉，可以接手慢慢查，也可以立刻连同理由转交给你。验证码从不等待，没有智能体在线时也不会等待。
- **缰绳在你手里。** 收件箱用一句话告诉你有几件事需要你：智能体请求做的事，点一下就能照做、改一改再发或者拒绝；它们转交给你的邮件和理由；以及被判为重要的邮件。“动态”里记着谁在什么时候做了什么、为什么。有哪些智能体、各自能做什么，只有你能决定。
- **自带邮件客户端。** 安全地按原貌阅读每封邮件；标记完成、稍后提醒、归档、回复或转发，一封或多封一起；实时打开任意文件夹或搜索整个邮箱；就所有邮件向大模型提问。可以添加到手机主屏幕，并在那里收到通知。
- **智能体有三种接入方式**：`/mcp` 上的 MCP、`/v1` 下同样的一套 HTTP 操作，以及命令行。服务器还自带 skill 和 `work_the_queue` prompt，告诉智能体该怎么处理队列。
- **看不到时会说。** 邮箱或大模型持续失败时会告警；可选的外部心跳能让别处的监控发现 mailsift 自己停了。

## 快速开始

需要 Docker 和 Compose。不需要克隆仓库，也不需要编写任何配置文件：启动只要一个文件 [`docker-compose.yml`](docker-compose.yml)，所有设置都在浏览器里完成。

```bash
mkdir mailsift && cd mailsift
curl -fsSLO https://raw.githubusercontent.com/itswl/mailsift/main/docker-compose.yml
docker compose up -d
docker compose logs mailsift
```

日志里会显示设置地址和一次性设置码。打开 `http://127.0.0.1:8410/`，输入设置码并设置管理员密码。然后添加邮箱（“测试连接”会登录一次并列出文件夹），按需配置 AI 模型和飞书机器人或 Webhook，最后点“启动 mailsift”。在此之前不会连接任何邮箱。

如果是远程服务器，先在你的电脑上建立 SSH 隧道，再在本机打开同一个地址：

```bash
ssh -N -L 8410:127.0.0.1:8410 you@your-server
```

端口只发布在服务器的回环地址上，mailsift 也只在本机地址或 HTTPS 下接受密码和令牌。要在手机或其他电脑上日常使用，请在前面配置 HTTPS 反向代理，见 [Deployment](docs/deployment.md#reaching-it-from-another-computer)。

Gmail 和 Outlook 通过 OAuth 登录，需要你在 Google 或 Microsoft 注册一次自己的 OAuth 应用，见 [Gmail and Outlook sign-in](docs/deployment.md#gmail-and-outlook-sign-in)。个人 Gmail 也可以改用应用专用密码，或者把 Gmail 整箱转发到一个用密码登录的邮箱（见 [Forwarding between mailboxes](docs/configuration.md#forwarding-between-mailboxes)）。这两件事的中文详解在讨论区：[#46 Gmail / Outlook 的 OAuth 授权](../../discussions/46) 和 [#47 邮箱转发](../../discussions/47)。它们写于 0.1.x，其中的 `.env` 和命令行步骤现在都在“设置”里完成，Google 和 Microsoft 一侧的步骤仍然适用。

## 智能体

在网页里打开“智能体”，点“添加智能体”。起个名字，选好初始角色（助理、操作员、见习或观察员），然后复制它的令牌：令牌只显示这一次，旁边附有三种接入方式。

```bash
claude mcp add --transport http mailsift https://mail.example.com/mcp --header "Authorization: Bearer <令牌>"
curl -s https://mail.example.com/v1/list_work -H "Authorization: Bearer <令牌>" -H "Content-Type: application/json" -d '{}'
MAILSIFT_URL=https://mail.example.com MAILSIFT_TOKEN=<令牌> node dist/src/main.js call whoami
```

不开浏览器，直接在服务器上操作：

```bash
docker compose exec mailsift node dist/src/main.js agent hermes            # 新建智能体，令牌只打印这一次
docker compose exec mailsift node dist/src/main.js agent hermes --revoke   # 收回它的令牌
```

之后在它的页面上逐项调整授权，再在“给智能体的指示”里用你自己的话写下要它们怎么做：每个智能体开工前都会先读。从 0.3 升级上来时，原来的只读、写入和管理三个令牌会变成名为 `reader`、`operator`、`admin` 的三个智能体，照常可用。详见 [Agents](docs/agent-model.md)。

## 网页

打开页面，用管理员密码登录。网页分五个部分；宽屏时排在左侧栏里，手机上收在菜单里，全部邮件则接在收件箱下面，同一页一直往下看。

- **收件箱**：先用一句话说清有几件事需要你。可以一键复制的新验证码；智能体请求做的事，可以“照做”“先改一改”或拒绝；它们转交给你的邮件和理由；被判为重要的邮件，点圆环标记完成，滑动一下稍后提醒；以及智能体正在处理的邮件。
- **邮件**：所有判断过的邮件，按天排列，可以筛选和搜索；可以就所有邮件提问；可以实时打开任意文件夹；可以多选后一起处理。手机上它就是收件箱页面的下半段，不用再切换。
- **动态**：智能体、你和 mailsift 做过的事和理由，按时间排列。
- **智能体**：每个智能体的授权，在“关”“先问我”“放手做”之间调整；唤醒地址、换新令牌、撤销；给智能体的指示，以及先看时间的长短。
- **设置**：邮箱、这台设备的通知、AI 模型、通知、分诊规则、检查与日报、隐私、网页邮件、访问、密码，以及系统状态。需要重启才能生效的修改会自动重启服务，见 [Configuration](docs/configuration.md)。

每封邮件都按原貌打开：远程图片等你同意才加载，跟踪像素直接丢弃，显示地址与实际去向不一致的链接会被标出。下面依次是它是怎么被判定的、谁转交给你的、智能体想拿它做什么，以及它的经过。

<img src="docs/images/web-mobile-zh.png" alt="手机上的收件箱：8 件事需要你，一个可以复制的新验证码，还有两个智能体的请求：一个要归档 6 封邮件，另一个要发一封回复，附有信的内容和理由" width="340">

通知和安装到主屏幕需要 HTTPS（或通过 localhost 打开页面）。详见 [docs/web-view.md](docs/web-view.md)。

## 常用命令

```bash
docker compose logs -f                                              # 查看日志
docker compose pull && docker compose up -d                         # 升级到最新镜像
docker compose exec mailsift node dist/src/main.js --check          # 查看保存的配置是否完整
docker compose exec mailsift node dist/src/main.js agents           # 列出智能体及各自的授权
docker compose exec mailsift node dist/src/main.js --reset-admin    # 忘记管理员密码时重置
```

所有命令和参数见 [docs/deployment.md](docs/deployment.md#commands)。

## 文档（英文）

- [Agents](docs/agent-model.md)：谁做什么、新建和接入智能体、授权与角色、只属于你的部分、请求、先看时间、转交、唤醒、操作记录，以及全部操作的列表。
- [Configuration](docs/configuration.md)：邮箱和文件夹、推送出口、推送阈值、自定义规则、日报、轮询限制、IMAP IDLE、告警、智能体相关设置。
- [Triage](docs/triage.md)：邮件怎么判定、大模型能看到什么、两段式分诊、降级兜底、验证码和登录链接。
- [Web view](docs/web-view.md)：网页的五个部分、阅读及其安全措施、处理、写信、提问、通知、快捷键，以及页面如何受到保护。
- [MCP](docs/mcp.md)：接入、按授权提供的工具、资源、实时句柄、prompt、错误码、附件、安全线索、审计。
- [Deployment and operations](docs/deployment.md)：Docker、首次启动、远程访问与 HTTPS、登录、Gmail 和 Outlook 的 OAuth、备份、升级、systemd、命令、监控、恢复。
- [Troubleshooting](docs/troubleshooting.md)：常见问题排查。
- [Signal event v1](docs/signal-event-v1.md)：Webhook 载荷里的 `signal` 对象。
- [Development](docs/development.md)：开发、本地预览和发版。

## License

MIT
