# Infinite Canvas

Infinite Canvas 是一个本地优先的多 API 生图无限画布。它提供可拖动、可缩放的画布，并能并发调用多个图片生成 API。项目不依赖第三方 Node.js 包，适合直接使用 Docker 镜像运行。

## 功能概览

- 无限画布平移、缩放和图片卡片拖动
- 多个 API 的启用和禁用
- 每个 API 单独设置并发上限
- API 满载时自动切换到其他已启用且可用的 API
- 极速分发模式会把总数量分摊到已选 API，避免批量任务按 API 数量成倍增长
- 根据近期平均耗时和失败率选择更合适的 API
- 支持速度优先、标准和高清三档生成质量
- 所有可用 API 都满载时自动排队
- 自动获取模型列表，也可以手动填写模型 ID
- 支持 OpenAI 兼容格式和 Gemini 原生格式
- 生成历史、重新生成、恢复到画布和下载图片
- 画布与历史导入、导出
- 图片和项目数据保存在浏览器 IndexedDB
- API 凭据只保存在本地 Node.js 服务进程内存中

## Docker 一键部署

确保机器已安装并启动 Docker，然后执行以下命令。首次启动时，Docker Compose 会根据项目中的 Dockerfile 构建镜像并在后台启动服务。

```bash
git clone git@github.com:zccztt/infinite-canvas.git
cd infinite-canvas
docker compose up -d
```

浏览器访问 `http://127.0.0.1:4173`。

查看容器状态

```bash
docker compose ps
```

查看实时日志

```bash
docker compose logs -f
```

停止并移除容器

```bash
docker compose down
```

Compose 默认把宿主机的 `4173` 端口映射到容器的 `4173` 端口。需要换端口时，修改 `docker-compose.yml` 中映射左侧的端口，例如 `8080:4173`，然后访问 `http://127.0.0.1:8080`。

## 本地开发

需要 Node.js 22 或更高版本。项目没有运行时依赖，进入项目目录后执行

```powershell
npm start
```

默认地址是 `http://127.0.0.1:4173`。

服务支持两个环境变量

- `PORT` 用于设置监听端口，默认值为 `4173`
- `HOST` 用于设置监听地址，默认值为 `127.0.0.1`

例如在 PowerShell 中使用其他端口

```powershell
$env:PORT = "8080"
npm start
```

Docker 部署时必须让服务监听容器网卡，因此镜像默认设置了 `HOST=0.0.0.0`。

## 配置 API

打开页面后，在 API 设置区域新增 API。每个 API 可以单独设置以下内容

- 名称，便于在画布中识别
- 根地址，只填写服务地址即可，不需要填写 `/v1`、`/openai/v1` 等后缀
- 适配器类型
- 凭据，匿名服务可以留空
- 启用状态
- 并发上限
- 模型 ID

填写根地址后点击获取模型。OpenAI 兼容适配器会依次尝试常见的模型路径，包括 `/v1/models`、`/openai/v1/models`、`/api/v1/models` 和 `/models`。生图请求会使用探测成功的对应路径。

Gemini 适配器会探测 `/v1beta/models`，并使用 Gemini 原生生图接口。

如果服务无法提供模型列表，可以直接填写模型 ID。API 地址由本地 Node.js 服务访问，浏览器只访问当前 Infinite Canvas 页面，因此可以减少跨域配置问题。

## 并发调度规则

每个 API 都有独立的并发计数和上限。默认的“极速分发 · 总数量”模式会创建总数量个任务，让调度器在已选 API 之间分配。需要每个 API 都生成相同数量时，切换到“逐个 API · 每个数量”。

调度器会综合考虑当前负载、近期平均耗时和失败率。新配置的 API 没有历史数据时仍会参与负载均衡。

每个任务的处理规则如下

1. 如果首选 API 仍有空闲并发，任务直接发送到该 API
2. 如果首选 API 已达到上限，任务会尝试其他已选择、已启用且配置完整的 API
3. 如果所有候选 API 都已满载，任务会保持排队，直到有并发槽位释放
4. 已禁用的 API 不会接收新任务

同一个 API 可以同时处理多个任务，但不会超过它设置的并发上限。

## 历史、画布和凭据

在页面顶部点击「新建画布」，或使用「当前画布」下拉框切换。每张画布会单独保存节点和缩放位置。切换画布时，进行中的生成任务仍会将结果添加到发起任务的画布。

在画布工具栏点击「撤回」和「重做」，可还原节点的新增、移除和拖动。快捷键为 `Ctrl/⌘ + Z` 撤回，`Ctrl/⌘ + Shift + Z` 或 `Ctrl + Y` 重做。撤回和重做记录按画布分开，刷新页面后会清空。

生成历史由工作区内所有画布共享。点击图片可查看完整的生成提示词，也可以把历史图片放到当前画布、重新生成或下载。画布和历史记录保存在当前浏览器的本地存储中，图片文件保存在 IndexedDB 中。清理站点数据会删除这些内容。

导出文件可备份所有画布和生成历史，文件中不含 API 凭据。导入会替换当前工作区，支持旧版单画布文件。

API 凭据只保存在 Node.js 服务进程内存中。容器或本地服务重启后，需要重新打开页面并重新配置凭据。凭据不会写入浏览器存储、项目导出文件或镜像文件。

## 常见问题排查

### 页面打不开

- 确认容器正在运行，可以执行 `docker ps`
- 确认端口映射没有被其他程序占用
- 查看日志，可以执行 `docker logs infinite-canvas`
- Compose 部署时可以执行 `docker compose ps` 和 `docker compose logs -f`

### API 无法获取模型

- 根地址只填写协议、域名和端口，不要附加 `/v1` 等路径
- 确认容器所在环境可以访问目标 API
- 确认适配器类型与目标服务的协议一致
- 如果服务不提供模型列表，手动填写模型 ID
- 需要认证时，在 API 设置中填写凭据

### API 返回跨域或网络错误

API 请求由本地 Node.js 服务发出。检查 Docker 容器网络是否能够访问目标地址，以及目标服务是否允许来自当前运行环境的请求。浏览器端只需要能访问 Infinite Canvas 本身。

### 重启后历史消失

历史和画布数据保存在浏览器端。请确认使用的是同一个浏览器、同一个访问地址，并且没有清理该站点的 IndexedDB 数据。服务端重启只会清空内存中的 API 凭据，不会主动删除浏览器中的历史。

## 测试

运行项目测试

```powershell
npm test
```

检查核心文件语法

```powershell
node --check server.mjs
node --check server/api-providers.mjs
node --check src/app.js
node --check src/api-adapters.js
```

## 项目结构

```text
.
├─ index.html              页面入口
├─ styles.css              页面样式
├─ src/                    前端画布、调度和 API 适配逻辑
├─ server.mjs              Node.js 静态文件服务和本地 API 代理
├─ server/                 服务端 API 适配与并发控制
├─ test/                   自动化测试
├─ Dockerfile              Docker 镜像构建文件
├─ docker-compose.yml      Compose 启动配置
└─ .dockerignore           Docker 构建上下文排除规则
```

## 安全说明

项目默认只监听 `127.0.0.1`。Docker 镜像内部使用 `0.0.0.0` 是为了让端口映射正常工作，请通过端口映射或反向代理限制外部访问范围。不要把 API 凭据写入 Dockerfile、Compose 文件、项目导出文件或公开日志。
