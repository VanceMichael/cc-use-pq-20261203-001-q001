
import type { Command } from '../contracts/commands.js';
import type { Book, Context, Demand, DemandLine, Destination, Shipment, ShipmentLine } from '../contracts/model.js';
import { admissibleLots, admissibleSubstituteLots, lookup, outlet, warehouse } from '../depot/inventory.js';
import { activeSubstitutions } from '../depot/substitution.js';
import { check, sum } from '../shared.js';

type DemandOpen=Extract<Command,{type:'demand.open'}>;
type DemandCancel=Extract<Command,{type:'demand.cancel'}>;
type Reserve=Extract<Command,{type:'shipment.reserve'}>;
type CancelShipment=Extract<Command,{type:'shipment.cancel'}>;

export function demandLine(demand: Demand, key: string): DemandLine {
  const line=demand.lines.find(item=>item.id===key);
  check(line,'NOT_FOUND','需求行 '+key+' 不存在',404);
  return line;
}

export function updateDemand(demand: Demand): void {
  if (demand.status==='open' && demand.lines.every(line=>line.delivered===line.requested)) {
    demand.status='fulfilled';
  }
}

export function outstanding(line: DemandLine): number {
  return line.requested-line.delivered-line.committed;
}

export function openDemand(context: Context, command: DemandOpen) {
  const {book,at}=context;
  check(!book.demands.has(command.demand),'ALREADY_EXISTS','需求编号已存在');
  const site=outlet(book,command.destination);
  check(command.due>at,'LATE_DEMAND','需求截止必须晚于提出时间');
  for (const item of command.lines) {
    lookup(book.articles,item.article,'物资');
  }
  const demand: Demand={
    id:command.demand,
    destination:site.id,
    due:command.due,
    raisedAt:at,
    notes:command.notes,
    lines:command.lines.map(source=>({...source})),
    status:'open',
    kit:command.kit,
  };
  book.demands.set(demand.id,demand);
  context.emit('demand.open',demand.id,[site.id,...demand.lines.map(line=>line.article)],{
    due:demand.due,
    kit:demand.kit,
    lines:demand.lines.map(line=>({id:line.id,article:line.article,quantity:line.requested,perPack:line.perPack??null})),
  });
  return demand;
}

export function cancelDemand(context: Context, command: DemandCancel) {
  const {book}=context;
  const demand=lookup(book.demands,command.demand,'需求');
  check(demand.status==='open','DEMAND_CLOSED','只有未结束的需求可撤销');
  check(demand.lines.every(line=>line.committed===0),'OPEN_COMMITMENT','需求还有已预留或在途的物资');
  check(![...book.shipments.values()].some(s=>s.demand===demand.id && s.status==='transit'),
    'OPEN_SHIPMENT','先结清在途交接再撤销需求');
  demand.status='cancelled';
  context.emit('demand.cancel',demand.id,[demand.destination],{
    reason:command.reason,delivered:sum(demand.lines,line=>line.delivered),
  });
  return demand;
}

interface Shortfall {
  line: string;
  requested: number;
  reserved: number;
  reason: 'stock' | 'already-covered';
}

function makeLine(id: string, demandLine: string, lot: string, quantity: number,
                  substitute: ShipmentLine['substitute']=null): ShipmentLine {
  return {id,demandLine,lot,quantity,accepted:0,refused:0,missing:0,recovered:0,substitute};
}

function placement(book: Book, demand: Demand, command: Reserve, group: Parameters<typeof admissibleLots>[3]) {
  const result: ShipmentLine[]=[];
  const shortfalls: Shortfall[]=[];
  const allocated=new Map<string,number>();
  for (const selected of command.selection) {
    const line=demandLine(demand,selected.line);
    const availableDemand=outstanding(line);
    const article=lookup(book.articles,line.article,'物资');
    let remaining=Math.min(selected.quantity,availableDemand);
    for (const lot of admissibleLots(book,command.depot,article,group,command.plannedArrival)) {
      const amount=Math.min(remaining,lot.available-(allocated.get(lot.id)??0));
      if (amount===0) {
        continue;
      }
      check(result.length<120,'TRUCK_LINES_LIMIT','一次出库最多使用 120 条批号分配行');
      result.push(makeLine('line-'+(result.length+1),line.id,lot.id,amount));
      allocated.set(lot.id,(allocated.get(lot.id)??0)+amount);
      remaining-=amount;
      if (!remaining) {
        break;
      }
    }
    const reserved=Math.min(selected.quantity,availableDemand)-remaining;
    if (reserved!==selected.quantity) {
      shortfalls.push({line:line.id,requested:selected.quantity,reserved,
        reason:remaining>0?'stock':'already-covered'});
    }
  }
  return {lines:result,shortfalls};
}

export function reserve(context: Context, command: Reserve) {
  const {book,at}=context;
  check(!book.shipments.has(command.shipment),'ALREADY_EXISTS','发运编号已使用');
  const demand=lookup(book.demands,command.demand,'需求');
  const site=outlet(book,demand.destination);
  warehouse(book,command.depot);
  check(demand.status==='open','DEMAND_CLOSED','只可为办理中的需求预留');
  check(command.plannedArrival>at && command.plannedArrival<=demand.due,
    'ARRIVAL_OUTSIDE_DEMAND','预计到达时间须在当前时间和需求截止之间');
  if (demand.kit) {
    check(command.packs!==null && command.selection.length===0,'INVALID_INPUT',
      '成套需求须用 packs 申请整包，不能按单物资 selection 预留',400);
    return reserveKit(context,command,demand,site.destination);
  }
  check(command.packs===null,'INVALID_INPUT','单物资需求不能按整包预留',400);
  const outcome=placement(book,demand,command,site.destination);
  check(command.partial || outcome.shortfalls.length===0,'SHORTFALL',
    '整单预留失败，缺口行 '+outcome.shortfalls.map(item=>item.line).join('、'));
  check(outcome.lines.length>0,'NO_ALLOCATION','没有找到可用且仍有未满足需求的物资');
  return commitReservation(context,command,demand,outcome.lines,outcome.shortfalls,null);
}

function commitReservation(context: Context, command: Reserve, demand: Demand,
                           lines: ShipmentLine[], shortfalls: Shortfall[], packs: number|null) {
  const {book,at}=context;
  for (const line of lines) {
    const lot=lookup(book.lots,line.lot,'批号');
    lot.available-=line.quantity;
    lot.reserved+=line.quantity;
    demandLine(demand,line.demandLine).committed+=line.substitute?line.quantity/line.substitute.ratio:line.quantity;
  }
  const shipment: Shipment={
    id:command.shipment,
    demand:demand.id,
    depot:command.depot,
    destination:demand.destination,
    plannedArrival:command.plannedArrival,
    createdAt:at,
    departedAt:null,
    closedAt:null,
    loadLabel:null,
    carrier:null,
    status:'loading',
    lines,
    packs,
  };
  book.shipments.set(shipment.id,shipment);
  context.emit('shipment.reserve',shipment.id,[demand.id,shipment.depot,...shipment.lines.map(line=>line.lot)],{
    destination:shipment.destination,plannedArrival:shipment.plannedArrival,packs,
    portions:shipment.lines.map(line=>({line:line.id,demandLine:line.demandLine,lot:line.lot,
      quantity:line.quantity,substitute:line.substitute})),
    shortfalls,
  });
  return {shipment,shortfalls};
}

interface KitPortion {
  line: ShipmentLine;
  demandLine: string;
  lot: string;
  physical: number;
  ratio: number;
  substitute: ShipmentLine['substitute'];
}

// 按一个需求行尝试覆盖 packs 个整包所需的折算量，先原物资后认可的替代品
function coverKitLine(book: Book, command: Reserve, group: Destination, wanted: DemandLine,
                      packs: number, taken: Map<string,number>, portions: KitPortion[]): boolean {
  const perPack=wanted.perPack!;
  // 本批最多覆盖 packs 个整包，但不能超过该行仍欠的折算量（已签收/已承诺部分不再重发）
  let remaining=Math.min(packs*perPack,outstanding(wanted));
  const article=lookup(book.articles,wanted.article,'物资');
  const pushPortion=(lotId:string, ratio:number, substitute:ShipmentLine['substitute'], physical:number)=>{
    taken.set(lotId,(taken.get(lotId)??0)+physical);
    portions.push({line:makeLine('line-'+(portions.length+1),wanted.id,lotId,physical,substitute),
      demandLine:wanted.id,lot:lotId,physical,ratio,substitute});
  };
  // 1) 原物资批号，按到期先后
  for (const lot of admissibleLots(book,command.depot,article,group,command.plannedArrival)) {
    if (remaining===0) {
      break;
    }
    const physical=Math.min(remaining,lot.available-(taken.get(lot.id)??0));
    if (physical<=0) {
      continue;
    }
    remaining-=physical;
    pushPortion(lot.id,1,null,physical);
  }
  // 2) 认可的替代规格，按折算比率从省到次省；限定用途批号在候选阶段已排除
  for (const rule of activeSubstitutions(book,group,wanted.article)) {
    if (remaining===0) {
      break;
    }
    const alternative=lookup(book.articles,rule.alternative,'替代物资');
    for (const lot of admissibleSubstituteLots(book,command.depot,alternative,group,command.plannedArrival)) {
      if (remaining===0) {
        break;
      }
      const free=lot.available-(taken.get(lot.id)??0);
      // 替代品按 ratio 的整数倍折算，宁可少替也不拆零
      const physical=Math.min(Math.floor(free/rule.ratio)*rule.ratio, remaining*rule.ratio);
      if (physical<=0) {
        continue;
      }
      remaining-=physical/rule.ratio;
      pushPortion(lot.id,rule.ratio,
        {article:wanted.article,alternative:rule.alternative,ratio:rule.ratio},physical);
    }
  }
  return remaining===0;
}

function reserveKit(context: Context, command: Reserve, demand: Demand, group: Destination) {
  const {book}=context;
  const askedPacks=command.packs!;
  check(askedPacks>0,'INVALID_INPUT','成套预留的包数至少为 1',400);
  const ordered=[...demand.lines].sort((a,b)=>a.id.localeCompare(b.id,'en'));
  // 不能对已经完整签收的整包重复许诺。每个仍有欠量的行至少对应一个待补整包，
  // 取各行 ceil(欠量/每包用量) 的最大值，得到还可承诺的整包数（破损/短少会重新打开欠量）。
  const openPacks=Math.max(...ordered.map(line=>Math.ceil(outstanding(line)/line.perPack!)));
  check(openPacks>0,'NO_ALLOCATION','该成套申请已没有可再承诺的整包');
  check(askedPacks<=openPacks,'SHORTFALL','请求包数超出该申请仍可承诺的 '+openPacks+' 包');
  const requestedPacks=askedPacks;
  // 先试算能组齐多少整包：逐包、逐行，所有行共用同一批已占用量，保证一件实物不会补两套
  let promised=0;
  let trial: KitPortion[]=[];
  for (let candidate=1;candidate<=requestedPacks;candidate++) {
    const taken=new Map<string,number>();
    const portions: KitPortion[]=[];
    const complete=ordered.every(line=>coverKitLine(book,command,group,line,candidate,taken,portions));
    if (!complete) {
      break;
    }
    promised=candidate;
    trial=portions;
  }
  check(promised>0 || command.partial,'NO_ALLOCATION','现有库存无法组齐任何完整生活包');
  check(command.partial || promised===requestedPacks,'SHORTFALL',
    '整单预留失败，仅能组齐 '+promised+' / '+requestedPacks+' 包');
  check(trial.length<=120,'TRUCK_LINES_LIMIT','一次出库最多使用 120 条批号分配行');
  const lines=trial.map(p=>p.line);
  const shortfalls: Shortfall[]=[];
  if (promised<requestedPacks) {
    for (const wanted of ordered) {
      const covered=sum(trial.filter(p=>p.demandLine===wanted.id),p=>p.physical/p.ratio);
      shortfalls.push({line:wanted.id,requested:requestedPacks*wanted.perPack!,
        reserved:covered,reason:'stock'});
    }
  }
  return commitReservation(context,command,demand,lines,shortfalls,promised);
}

export function cancelShipment(context: Context, command: CancelShipment) {
  const {book,at}=context;
  const shipment=lookup(book.shipments,command.shipment,'发运');
  check(shipment.status==='loading','ALREADY_DEPARTED','只能取消尚未出库的发运');
  const demand=lookup(book.demands,shipment.demand,'需求');
  for (const line of shipment.lines) {
    const lot=lookup(book.lots,line.lot,'批号');
    lot.reserved-=line.quantity;
    lot.available+=line.quantity;
    demandLine(demand,line.demandLine).committed-=line.substitute?line.quantity/line.substitute.ratio:line.quantity;
  }
  shipment.status='cancelled';
  shipment.closedAt=at;
  context.emit('shipment.cancel',shipment.id,[shipment.demand,...shipment.lines.map(line=>line.lot)],{
    reason:command.reason,returned:sum(shipment.lines,line=>line.quantity),
  });
  return shipment;
}
