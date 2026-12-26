# 雷霆羽球 · Thunder Smash

[Cloudflare 入口](https://thunder-smash-duel.campus-tours-124e89.workers.dev/) · [GitHub Pages 入口](https://wujunhao061231.github.io/thunder-smash/)

这是一个适配手机和电脑的 2D 动漫风羽毛球游戏。选择单机对战、扣杀训练或好友联机，先到 7 分获胜。

## 在海滨球场练习跳扣

进入「扣杀训练」后，每球开始时能量全满。等金色准星出现，点「扣杀」打出金色的完美扣杀，也可以点「必杀」体验雷霆绝杀。按住方向可选择扣杀的前后场落点。在暂停菜单可以调整震感和画质。

## 操作

手机横屏使用半透明按键，左手移动，右手击球。按住扣杀可自动起跳，等待金色准星亮起再点按可触发完美扣杀。跳扣出手前点吊球可临时变招。

电脑使用 A 和 D 移动、W 跳跃、Shift 闪步、J 发球或击球、K 扣杀、L 吊球、空格释放必杀。按 Esc 暂停。

## 好友联机

一人选择「好友联机」并创建房间。另一人打开邀请链接，或在网页里输入 8 位房间码。两位玩家都控制自己屏幕左侧的人物。只和信任的好友分享房间码。双方都可以在场上查看延迟。

两个入口共用 Cloudflare 房间。配对后可以直接开打。左上角的数字是两台设备之间的往返延迟，单位为毫秒。显示「直连」时，双方通过 WebRTC 交换比赛数据。显示「中继」时，双方通过 Cloudflare WebSocket 交换比赛数据。只打开单机或训练模式不会连接房间服务。

游戏先用中继开局，同时测试直连。两条线路速度接近时优先直连。比赛中如果一条线路持续更快，双方会自动切换。测速包含对方浏览器回复的时间。即使是直连，两台设备也可能通过公网通信。两位玩家在同一地点时，可以试着连到同一个 Wi-Fi，再重新建房比较延迟。

直连时，人物位置与击球消息分开发送，过时的位置会被忽略。游戏根据延迟调整击球方看到的羽球进度。接球方保留完整的反应时间。网络切换时，游戏会补发尚未确认的击球或得分，重复的消息只会结算一次。

一方短暂掉线时，保留双方页面，游戏会尝试重连。重连成功后保留比分，当前一球重新发球。主动退出会关闭房间。若好友进入旧版大厅，请双方刷新网页后重新开房。

## 部署到 Cloudflare

仓库内的 `cloudflare/src/index.js` 负责双人配对、交换连接信息和转发消息。每个八位房间号对应一个 Durable Object。服务只在当前房间连接里保留席位信息，不保存比赛录像或聊天记录。

在仓库根目录执行以下命令，准备静态页面并部署到已登录的 Cloudflare 账号。

```sh
cd cloudflare
node prepare.mjs
npx wrangler@4 deploy
```

可以把最后一行换成 `npx wrangler@4 dev --local` 在本机运行。浏览器打开 [本地联机版](http://127.0.0.1:8787/)。服务状态可通过同域的 `/health` 检查。

## 自己的网页服务器

上传根目录的 `index.html` 就能玩单机和训练。使用自己的域名联机时，请在 `cloudflare/src/index.js` 的 `origins` 添加网页来源，包含协议和域名，不加路径。将 `index.html` 中的 `duelOrigin` 指向自己部署的 Worker 后重新发布。直接在 Worker 的 workers.dev 地址打开时，网页自动连接同域房间。使用 HTTPS 托管，方便复制邀请链接。

## 技术资料

实时配对采用 [Cloudflare Durable Objects 的 WebSocket 接口](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)，网页与游戏资源通过 [Workers 静态资源绑定](https://developers.cloudflare.com/workers/static-assets/binding/) 提供。
