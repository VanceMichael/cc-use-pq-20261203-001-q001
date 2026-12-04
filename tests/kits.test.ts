
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Demand, Shipment } from '../src/contracts/model.js';
import { availability, view } from '../src/depot/queries.js';
import { exec, hour, inspect, session } from './setup.js';

function world(store: ReturnType<typeof session>['store']) {
  exec(store,'site.register',{site:'hub',label:'物资仓',kind:'depot',destination:'general'},'hub');
  exec(store,'site.register',{site:'camp',label:'安置点甲',kind:'distribution',destination:'shelter'},'camp');
  exec(store,'site.register',{site:'camp-b',label:'安置点乙',kind:'distribution',destination:'shelter'},'camp-b');
  exec(store,'article.register',{article:'water',label:'瓶装饮用水',kind:'drinking-water',unit:'瓶',minimumSecondsAtDelivery:0},'a-water');
  exec(store,'article.register',{article:'blanket',label:'毛毯',kind:'shelter-supply',unit:'条',minimumSecondsAtDelivery:0},'a-blanket');
  exec(store,'article.register',{article:'jug',label:'桶装水',kind:'drinking-water',unit:'桶',minimumSecondsAtDelivery:0},'a-jug');
  // 安置点认可：每 2 桶水可替代 1 瓶饮用水（按安置点发放类别 shelter 登记，两个安置点共用）
  exec(store,'substitution.register',{substitution:'jug-for-water',destination:'camp',article:'water',alternative:'jug',ratio:2},'sub-camp');
  const lot=(lot:string,article:string,quantity:number,extra:Record<string,unknown>={})=>
    exec(store,'lot.receive',{lot,depot:'hub',article,donatedBy:'社区',expiresAt:hour(20),
      allowed:['shelter'],quantity,condition:'available',...extra},'lot-'+lot);
  lot('water-canonical','water',1);                 // 原规格饮用水，仅够 1 瓶，迫使走替代品
  lot('blanket-canonical','blanket',20);            // 毛毯充足，让水成为唯一瓶颈
  // 共享批号先入库，FEFO 会在同到期日的替代品中优先选它
  exec(store,'lot.receive',{lot:'jug-shared',depot:'hub',article:'jug',donatedBy:'社区',expiresAt:hour(19),
    allowed:['shelter'],quantity:10,condition:'available',earmarked:false},'lot-jug-shared');
  lot('jug-earmarked','jug',10,{earmarked:true});  // 捐赠限定用途，规格相符也不能替代
  lot('jug-reserve','jug',4);                       // 后续补发用的合规替代品
}

const kitLines=()=>[
  {line:'water-line',article:'water',perPack:1},
  {line:'blanket-line',article:'blanket',perPack:2},
];

function openKit(store: ReturnType<typeof session>['store'], demand:string, destination='camp', packs=3) {
  return exec(store,'demand.open',{demand,destination,due:hour(18),notes:'生活包成套申请',
    kit:{id:demand+'-kit',packs,components:kitLines()}},'open-'+demand);
}

function reserveKit(store: ReturnType<typeof session>['store'], shipment:string, demand:string, packs:number, partial=false) {
  return exec(store,'shipment.reserve',{shipment,demand,depot:'hub',plannedArrival:hour(10),packs,partial},
    'reserve-'+shipment);
}

test('whole-pack reservation uses canonical first then the approved ratio and never reuses one physical item for two packs',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  openKit(store,'need-a');
  const out=inspect<{shipment:Shipment;shortfalls:unknown[]}>(reserveKit(store,'ship-a','need-a',3).acknowledgement.result);
  // 1 瓶原规格水 + 4 桶替代品（折算 2 瓶）+ 6 条毛毯 = 3 个整包
  assert.equal(out.shipment.packs,3);
  assert.deepEqual(out.shipment.lines.map(l=>[l.lot,l.quantity,l.substitute?.ratio??null]).sort(),
    [['blanket-canonical',6,null],['jug-shared',4,2],['water-canonical',1,null]].sort());
  assert.equal(out.shortfalls.length,0);
  // 共享批号已被占用 4 桶，只剩 6 桶可用
  assert.deepEqual(store.read(b=>{
    const lot=b.lots.get('jug-shared')!;
    return [lot.available,lot.reserved];
  }),[6,4]);

  // 第二笔申请共享同一批复制品：已预留的 4 桶不能再被许诺
  openKit(store,'need-b','camp-b');
  const second=inspect<{shipment:Shipment}>(reserveKit(store,'ship-b','need-b',3,true).acknowledgement.result);
  // 毛毯 8 条够 4 包；水：共享批号剩 6 桶折算 3 瓶，且限定用途批号被排除
  assert.equal(second.shipment.packs,3);
  const jugLine=second.shipment.lines.find(l=>l.lot==='jug-shared')!;
  assert.equal(jugLine.quantity,6);
  assert.equal(second.shipment.lines.some(l=>l.lot==='jug-earmarked'),false);
  // 共享批号 10 桶全部被两笔申请分别承诺，合计 4+6，没有同一实物被重复许诺
  assert.equal(store.read(b=>b.lots.get('jug-shared')!.reserved),10);
  assert.equal(store.read(b=>b.lots.get('jug-earmarked')!.reserved),0);
});

test('a non-partial whole-pack reservation refuses to promise more packs than can be assembled',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  // 只申请 2 包，但库存连 2 包都组不齐：水原规格 1 瓶 + 共享批号折算最多 5 瓶，受限于其他品项时验证整包门槛
  openKit(store,'need-a',undefined,2);
  // 毛毯只放 2 条（每包 2 条），水虽充足，整包也只能组 1 包
  exec(store,'lot.hold',{lot:'blanket-canonical',quantity:18,reason:'转拨'},'hold-blanket');
  assert.throws(()=>reserveKit(store,'ship-a','need-a',2,false),/仅能组齐 1 \/ 2 包/);
  const partial=inspect<{shipment:Shipment;shortfalls:unknown[]}>(reserveKit(store,'ship-a','need-a',2,true).acknowledgement.result);
  assert.equal(partial.shipment.packs,1);
  assert.equal(partial.shortfalls.length,2);
});

test('split receipts expose loose parts, retained substitutes and the real replenishment need',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  openKit(store,'need-a');
  // 第一车只发 2 个整包的物资：1 瓶原水 + 2 桶替代品（折算 1 瓶）+ 4 条毛毯
  const first=inspect<{shipment:Shipment}>(reserveKit(store,'ship-a','need-a',2).acknowledgement.result);
  assert.equal(first.shipment.packs,2);
  exec(store,'shipment.depart',{shipment:'ship-a',carrier:'当班司机',loadLabel:'truck-a'},'depart-a');
  const lineId=(shipment:Shipment,lot:string)=>shipment.lines.find(l=>l.lot===lot)!.id;

  // 第一次签收：替代品先到；后到的 4 条毛毯中有 2 条破损拒收，实际只收到 2 条
  exec(store,'shipment.receipt',{shipment:'ship-a',receipt:'proof-1',receiver:'camp',lines:[
    {line:lineId(first.shipment,'water-canonical'),accepted:1,refused:0,missing:0},
    {line:lineId(first.shipment,'jug-shared'),accepted:2,refused:0,missing:0},
    {line:lineId(first.shipment,'blanket-canonical'),accepted:2,refused:2,missing:0,reason:'damaged'},
  ]},'receipt-1');
  exec(store,'shipment.close',{shipment:'ship-a'},'close-a');

  const midway=inspect<{kit:{packsReadyToIssue:number;openPacks:number;lines:Record<string,unknown>[]};
    looseSubstitutes:Record<string,unknown>[]}>(store.read(b=>view(b,{kind:'demand',demand:'need-a'})));
  // 水折算 2 瓶够 2 包，但毛毯只到 2 条（每包 2 条），只能组齐 1 个可发放整包
  assert.equal(midway.kit.packsReadyToIssue,1);
  assert.equal(midway.kit.openPacks,2);
  const waterRow=midway.kit.lines.find(l=>l.article==='water')!;
  // 水共签收折算 2 瓶（1 瓶原水 + 2 桶折 1 瓶），组 1 包用掉 1 瓶，剩 1 瓶散件
  assert.deepEqual([waterRow.receivedEquivalent,waterRow.receivedAlternativeEquivalent,waterRow.looseEquivalent],
    [2,1,1]);
  // 那 1 瓶折算的替代品（2 桶）留在原申请等下一次补齐，没有被强行算作完成
  assert.deepEqual(midway.looseSubstitutes.map(s=>({lot:s.lot,loosePhysical:s.loosePhysical})),
    [{lot:'jug-shared',loosePhysical:2}]);

  // 第二车补发剩余 2 个整包：水还差 1 瓶折算（再领 2 桶替代品），毛毯还差 4 条
  const second=inspect<{shipment:Shipment}>(reserveKit(store,'ship-b','need-a',2,true).acknowledgement.result);
  assert.equal(second.shipment.packs,2);
  exec(store,'shipment.depart',{shipment:'ship-b',carrier:'当班司机乙',loadLabel:'truck-b'},'depart-b');
  exec(store,'shipment.receipt',{shipment:'ship-b',receipt:'proof-2',receiver:'camp',
    lines:second.shipment.lines.map(l=>({line:l.id,accepted:l.quantity,refused:0,missing:0}))},'receipt-2');
  exec(store,'shipment.close',{shipment:'ship-b'},'close-b');

  const after=inspect<{kit:{packsReadyToIssue:number;lines:Record<string,unknown>[]};
    looseSubstitutes:Record<string,unknown>[];demand:Demand}>(
    store.read(b=>view(b,{kind:'demand',demand:'need-a'})));
  // 累计水折算 3 瓶、毛毯 6 条，可发放 3 个整包
  assert.equal(after.kit.packsReadyToIssue,3);
  const water=after.kit.lines.find(l=>l.article==='water')!;
  const blanket=after.kit.lines.find(l=>l.article==='blanket')!;
  assert.equal(water.looseEquivalent,0);
  assert.equal(blanket.looseEquivalent,0);
  assert.equal(water.replenishNeeded,0);
  assert.equal(blanket.replenishNeeded,0);
  // 所有替代品都已组进整包，不再有留待补齐的替代实物
  assert.deepEqual(after.looseSubstitutes,[]);
  assert.equal(after.demand.status,'fulfilled');
  // 第二车按真正缺口补发：4 条毛毯 + 2 桶替代品，没有重复申领第一车已签收的那 2 桶
  assert.deepEqual(second.shipment.lines.map(l=>[l.lot,l.quantity,l.substitute?.ratio??null]).sort(),
    [['blanket-canonical',4,null],['jug-shared',2,2]].sort());
});

test('refused or missing substitutes never count as completed and follow ratio divisibility',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  openKit(store,'need-a');
  const reserved=inspect<{shipment:Shipment}>(reserveKit(store,'ship-a','need-a',3).acknowledgement.result);
  exec(store,'shipment.depart',{shipment:'ship-a',carrier:'当班司机',loadLabel:'truck-a'},'depart-a');
  const jug=reserved.shipment.lines.find(l=>l.lot==='jug-shared')!;
  // 替代品签收数量不是比率 2 的整数倍，必须拒绝
  assert.throws(()=>exec(store,'shipment.receipt',{shipment:'ship-a',receipt:'bad',receiver:'camp',lines:[
    {line:jug.id,accepted:3,refused:0,missing:1},
  ]},'bad-receipt'),/折算比率/);
  // 整笔回滚，台账不变
  assert.equal(store.read(b=>b.lots.get('jug-shared')!.transit),4);
  assert.equal(store.read(b=>b.exceptions.size),0);

  // 4 桶中 2 桶短少：短少不计完成，水行只确认 1 瓶折算
  exec(store,'shipment.receipt',{shipment:'ship-a',receipt:'proof',receiver:'camp',lines:[
    {line:jug.id,accepted:2,refused:0,missing:2},
  ]},'receipt-short');
  const demand=store.read(b=>b.demands.get('need-a')!);
  const waterLine=demand.lines.find(l=>l.article==='water')!;
  assert.equal(waterLine.delivered,1);
  assert.equal(waterLine.committed,1); // 短少的 2 桶折算 1 瓶从承诺中扣除
});

test('earmarked lots are never selected as substitutes even when otherwise eligible',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  // 把所有合规替代批号清空到共享批号只剩 2 桶，限定用途批号有 10 桶
  exec(store,'lot.hold',{lot:'jug-shared',quantity:8,reason:'抽检'},'hold-shared');
  exec(store,'lot.hold',{lot:'jug-reserve',quantity:4,reason:'转拨'},'hold-reserve');
  openKit(store,'need-a');
  // 水：1 瓶原水 + 合规替代品折算 1 瓶 = 2 瓶 → 能组 2 包；限定用途批号被排除，第三包缺料
  const out=inspect<{shipment:Shipment;shortfalls:unknown[]}>(
    reserveKit(store,'ship-a','need-a',3,true).acknowledgement.result);
  assert.equal(out.shipment.packs,2);
  const jugPortion=out.shipment.lines.find(l=>l.lot==='jug-shared');
  assert.equal(jugPortion?.quantity,2);
  assert.equal(out.shipment.lines.some(l=>l.lot==='jug-earmarked'),false);
  assert.equal(out.shortfalls.length,2);
});

test('availability view lists approved alternatives and flags donor-restricted lots',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  openKit(store,'need-a');
  const data=store.read(b=>availability(b,'hub','need-a',hour(10)));
  const water=(data.lines as {article:string;alternatives:{ratio:number;sources:{id:string;reason:string}[]}[]}[])
    .find(l=>l.article==='water')!;
  assert.equal(water.alternatives.length,1);
  assert.equal(water.alternatives[0]!.ratio,2);
  const earmarked=water.alternatives[0]!.sources.find(s=>s.id==='jug-earmarked')!;
  assert.equal(earmarked.reason,'donor-restriction');
  const shared=water.alternatives[0]!.sources.find(s=>s.id==='jug-shared')!;
  assert.equal(shared.reason,'eligible');
});

test('disabling an approved substitution removes it from later reservations',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  exec(store,'substitution.toggle',{substitution:'jug-for-water',enabled:false},'toggle-off');
  openKit(store,'need-a');
  // 停用认可后不能再用桶替代，仅 1 瓶原规格水 → 只能组 1 个整包
  const out=inspect<{shipment:Shipment}>(reserveKit(store,'ship-a','need-a',3,true).acknowledgement.result);
  assert.equal(out.shipment.packs,1);
  assert.equal(out.shipment.lines.every(l=>l.substitute===null),true);
  assert.equal(out.shipment.lines.some(l=>l.lot==='jug-shared'),false);
});

test('the ledger reconciles after the full kit lifecycle',t=>{
  const {store}=session();
  t.after(()=>store.close());
  world(store);
  openKit(store,'need-a');
  const reserved=inspect<{shipment:Shipment}>(reserveKit(store,'ship-a','need-a',3).acknowledgement.result);
  exec(store,'shipment.depart',{shipment:'ship-a',carrier:'当班司机',loadLabel:'truck-a'},'depart-a');
  const idOf=(lot:string)=>reserved.shipment.lines.find(l=>l.lot===lot)!.id;
  exec(store,'shipment.receipt',{shipment:'ship-a',receipt:'proof-1',receiver:'camp',lines:[
    {line:idOf('water-canonical'),accepted:1,refused:0,missing:0},
    {line:idOf('jug-shared'),accepted:4,refused:0,missing:0},
    {line:idOf('blanket-canonical'),accepted:4,refused:2,missing:0,reason:'damaged'},
  ]},'r1');
  exec(store,'shipment.close',{shipment:'ship-a'},'close');
  // 拒收的 2 条毛毯在接收点隔离，只能就地处置
  const caseId=store.read(b=>[...b.exceptions.values()].find(c=>c.shipment==='ship-a')!.id);
  exec(store,'exception.decide',{exception:caseId,quantity:2,decision:'dispose',note:'破损销毁'},'dispose');
  // 水的 3 瓶折算已齐，毛毯只签 4 条：再补 1 个整包所需的 2 条即可发齐 3 包
  const topUp=inspect<{shipment:Shipment}>(reserveKit(store,'ship-b','need-a',1,true).acknowledgement.result);
  assert.equal(topUp.shipment.packs,1);
  assert.deepEqual(topUp.shipment.lines.map(l=>l.lot),['blanket-canonical']);
  exec(store,'shipment.depart',{shipment:'ship-b',carrier:'当班司机乙',loadLabel:'truck-b'},'depart-b');
  exec(store,'shipment.receipt',{shipment:'ship-b',receipt:'proof-2',receiver:'camp',
    lines:topUp.shipment.lines.map(l=>({line:l.id,accepted:l.quantity,refused:0,missing:0}))},'r2');
  exec(store,'shipment.close',{shipment:'ship-b'},'close2');
  assert.equal(store.inspectIntegrity().ok,true);
  assert.equal(store.read(b=>b.demands.get('need-a')!.status),'fulfilled');
});
