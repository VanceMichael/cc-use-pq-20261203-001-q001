
# 救援物资调度与签收台

适用于有多个本地仓库和接收点的物资调度。服务将预留、车辆交接、实际签收和差异处理登记为不同状态，支持按批号追查去向。

## 启动和检查

使用 Node.js 22.13 或更新版本。TypeScript 编译器版本在锁文件中固定。

    npm ci
    npm run build
    npm start

服务默认监听 127.0.0.1:3100，环境变量 PORT、HOST 和 RELIEF_DATABASE 可指定监听方式和 SQLite 路径。默认数据库位于 data/relief.sqlite。服务用于受控本机或内网环境，假设访问者是有权操作的值班人员。独立演示使用临时数据库。

    npm test
    npm run acceptance

验收会通过 HTTP 完成一笔真实的入库、预留、出库与签收。最后将拒收部分和后来找回的短少留在隔离状态，再重开台账核对。

## 登记和写入

POST /api/commands 接受 JSON 对象。外层 key 是全服务唯一的请求编号，command 包含业务操作及参数，ifRevision 可要求从指定台账版本办理。成功新建返回 201，完全相同的请求重试返回原回执和 200，复用编号改内容或过时版本返回 409。响应 ETag 提供台账版本，时间使用精确到秒的 UTC。

| 操作 | 主要字段 |
| --- | --- |
| site.register | site、label、kind（depot 或 distribution）、destination（general、shelter 或 clinic） |
| site.toggle | site、enabled |
| article.register | article、label、kind（food、drinking-water 或 shelter-supply）、unit、minimumSecondsAtDelivery |
| substitution.register | substitution、destination、article、alternative、ratio（每折算 1 个原物资所需替代品数量） |
| substitution.toggle | substitution、enabled |
| lot.receive | lot、depot、article、donatedBy、expiresAt、allowed（接收类别数组）、quantity、condition（available 或 held），隔离需有 reason；earmarked 标记捐赠限定用途 |
| lot.hold | lot、quantity、reason |
| exception.decide | exception、quantity、decision（release 或 dispose）、note |
| demand.open | demand、destination、due、notes；单物资单据填 lines（line、article、quantity），成套申请改填 kit（id、packs、components，每个组件含 line、article、perPack） |
| demand.cancel | demand、reason |
| shipment.reserve | 单物资：shipment、demand、depot、plannedArrival、selection（line、quantity）、partial；成套：改填 packs（整包数）与 partial |
| shipment.depart | shipment、carrier、loadLabel |
| shipment.cancel | shipment、reason |
| shipment.receipt | shipment、receipt、receiver、lines（每行的 line、accepted、refused、missing），拒收需给 reason（damaged、expired 或 wrong-label）；替代品行三类数量都须是 ratio 的整数倍 |
| shipment.close | shipment |
| shipment.recover | shipment、line、quantity、note |

同一批号可拆给多个需求，预留按可满足用途及送达时效的批号尽早到期排序。待出库发运可以整笔取消。已出库只有最终说明各行实物去向才可关闭。确认的短少找回后进入接收点隔离，需求只有实际签收后才扣减未收货量。停用接收点不能接新单，但已经发出的货依然可以据实登记。仓内隔离只在尚未过期且仓库可受理时可以放行。接收点隔离品只办理就地处置。

## 成套生活包与认可替代

安置点可用 `substitution.register` 事先认可“某发放类别下，用另一规格按 ratio 折算替代某物资”，认可关系可随时停用。成套需求在 `demand.open` 的 `kit` 中登记每包组件和申请包数，原有单物资单据保持不变。

- `shipment.reserve` 对成套需求只接受 `packs`，系统按整包试算：每个组件先取原物资批号，不足时再按认可比率取非限定用途的替代批号，替代品只按 ratio 的整数倍折算。库存只够部分时，`partial:true` 会承诺能组齐的最大整包数；同一次预留共用一张已占用清单，一件实物不会同时补两套，跨发运也靠批号 `available`/`reserved` 台账自然互斥。
- 捐赠时限定用途（`earmarked:true`）的批号即使规格正好也不能充当替代品，只能按原物资发放。
- 一套物资可分多次发运、多次签收。替代品按 ratio 折算计入需求行的承诺与签收量，批号实物台账仍按原单位记账；替代品的签收、拒收、短少数量都必须是 ratio 的整数倍，拒收和短少不计入完成。
- `GET /api/demands/{id}` 的 `kit` 段给出可真正发放的完整包数（`packsReadyToIssue`，按各组件已签收折算量取小）、仍开着的包数、每行已收散件与真正还需补发的折算量；`looseSubstitutes` 列出已签收但尚未组进整包、留待下一次补齐的替代实物。后续补发只按未满足的折算量配货，不会再领一份已经签收的替代品。已组进整包的组件不能再配下一套。
- 装车单 `GET /api/shipments/{id}/manifest` 在替代行标注原物资、替代规格、比率和折算量，并标出批号是否捐赠限定。

## 查询

- GET /api/directory 读取地点和物资配置。
- GET /api/inventory 可按 depot、article 筛选，GET /api/ledger 核对各类存量及差额。
- GET /api/lots/{id}、/api/demands/{id}、/api/shipments/{id}、/api/exceptions/{id} 查看跟踪详情，GET /api/shipments/{id}/manifest 查看装车单。
- GET /api/boards/{site}?through=... 看接收点当班货物，GET /api/depot-board?depot=...&until=... 看仓内和装车状态，两者可给 at。视图按当前台账解释观察时刻，不提供历史状态。
- GET /api/forecast?depots=...&horizon=... 可给 at 和 leadSeconds，按期限试算余量，逗号分隔仓库编号。试算没有预留效力。GET /api/availability?depot=...&demand=...&arrival=... 查看单仓可用性。
- GET /api/stock-flow?lot=...&from=...&until=... 读指定时段（含起点、不含终点）的库存流水和期初期末，支持 after、limit。每个事件的多个去向会一起返回。
- GET /api/timeline 可按 subject 查业务记账，after 是上页返回的游标，limit 控制每页条数。GET /api/integrity 核对当前业务快照和流水的完整性。
