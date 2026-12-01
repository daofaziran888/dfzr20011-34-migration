# 水域生态巡护记录

巡护员、监测员和河长在移动端中记录水域生态巡护路线、水质采样与岸线变化，支持离线工作、断网回传和现场照片归档。

界面使用 Vue 3 + Vite + TypeScript，服务使用 FastAPI（Python）。
两边各自独立启动，前端 dev server 已关掉自动打开页面，启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/data/modules.ts              18个业务模块配置
│   ├── src/api/              统一请求封装
│   ├── src/utils/offline-queue.ts       旧格式离线队列（未升级老页面保留实现）
│   ├── src/utils/offline-queue-v2.ts    新版队列核心：迁移/回滚/凭据/签收
│   ├── src/utils/offline-queue-idb.ts   IndexedDB 队列库
│   ├── src/utils/offline-queue-client.ts 浏览器端队列单例
│   ├── tests/                node --test 离线队列场景测试
│   └── vite.config.ts        dev server 配置（open: false）
├── backend/                  FastAPI（Python） 后端
│   ├── app/routers/resource.py  通用查询/导出/登记/动作接口 + 离线同步/签收核对
│   ├── app/services/<key>.py    每个模块独立领域逻辑
│   ├── app/services/base.py     共享服务骨架
│   ├── app/services/offline_sync.py 离线批量回传（凭据幂等 + 登记编号去重）
│   ├── app/store.py          内存数据仓库与示例数据
│   └── tests/test_offline_rollback.py 回滚兼容场景测试
├── .gitignore
└── docker-compose.yml
```

## 离线队列迁移（localStorage → IndexedDB）

- 新版启动时把旧格式存量**先复制进 IndexedDB 再清理** localStorage；中途关掉应用，
  下次重跑按凭据去重，每笔未办记录都能找回。
- 每条离线记录携带**可回滚登记凭据**（登记编号、时间、数量、备注原样保留），
  巡护员凭它认出"已经交过"（submitted/acked）和"仍要交"（pending）的记录；
  签收回条迟到时条目保持已交待签收，重交由服务端凭据幂等去重。
- 部署出错可退回**兼容版**（仍用旧存储格式）：未签收记录写回旧格式，
  未升级老页面留下的字段也能继续迁入；兼容版另可用 `POST /api/offline/ack` 做签收核对。
- 同一观测被旧/新两种格式重复提交时，服务端按登记编号只保留一条正式记录。

```bash
# 前端队列场景测试（node --test 直接跑 TypeScript）
cd frontend && npm test
# 后端回滚场景测试
cd backend && .venv/bin/python -m unittest discover -s tests
```

## 启动

### 后端

```bash
cd backend
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
./run.sh
```

健康检查：`curl http://127.0.0.1:8000/api/health`

### 前端

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，
需要自己访问。`/api` 由 vite 代理到后端 `http://127.0.0.1:8000`。

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 巡护路线 | `patrol_route` | 路线 | 路线名称、起止点位、巡护频次 |
| 水质采样 | `water_sample` | 采样记录 | 采样点、pH值、溶解氧 |
| 岸线变化 | `bankline` | 岸线记录 | 观测点位、变化类型、变化幅度 |
| 物种观察 | `species` | 物种记录 | 物种名称、个体数量、观察生境 |
| 气象观测 | `weather` | 气象记录 | 观测时间、气温、风速 |
| 现场影像 | `photo` | 影像记录 | 拍摄位置、拍摄时间、图片描述 |
| 污染事件 | `pollution` | 事件记录 | 事件描述、发现位置、污染类型 |
| 监测设备 | `device` | 设备 | 设备编号、设备类型、安装位置 |
| 离线同步 | `offline_sync` | 同步队列 | 同步类型、数据条数、创建时间 |
| 任务派发 | `dispatch` | 任务单 | 任务内容、指派人员、执行时段 |
| 月度简报 | `report` | 简报 | 简报周期、覆盖河段、异常项数 |
| 整改督办 | `rectify` | 整改单 | 整改事项、责任单位、整改期限 |
| 季度评估 | `season_report` | 评估报告 | 评估指标、数据来源、评分结果 |
| 本底调查 | `baseline` | 调查记录 | 调查区域、调查方法、调查人员 |
| 预警阈值 | `warning` | 阈值配置 | 监测指标、预警上限、预警下限 |
| 巡护船艇 | `vehicle` | 船艇记录 | 船艇编号、船艇类型、巡航里程 |
| 协调会议 | `meeting` | 会议记录 | 会议主题、参会单位、决议事项 |
| 界桩标识 | `marker` | 界桩 | 界桩编号、经纬度、设置日期 |

## 约定

- 全部模块共享`frontend/src/views/WorkbenchView.vue|tsx`和一套资源路由。
- 各模块的校验和状态流转位于对应的服务文件中。
- 列表接口统一返回 `{ items, total, page, size }`，动作接口统一返回 `{ ok, message }`。
- 状态流转只允许在 `app/services` 里改，路由层不做业务判断。
