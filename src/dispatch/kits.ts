
import type { Book, Demand, DemandLine, Shipment } from '../contracts/model.js';

interface LineProgress {
  line: DemandLine;
  // 已签收的原物资折算量（含替代品折算）
  receivedEquivalent: number;
  // 其中以替代品签收的折算量
  receivedAlternativeEquivalent: number;
  // 已组进完整包而消耗的折算量
  consumedEquivalent: number;
  // 留在接收点、尚未组成整包的散件折算量
  looseEquivalent: number;
  // 已承诺（预留或在途）尚未签收的折算量
  promisedEquivalent: number;
  // 真正还需补发的折算量（原订单扣除已签收和已承诺）
  replenishNeeded: number;
}

export interface KitProgress {
  kitId: string;
  requestedPacks: number;
  perPack: Record<string, number>;
  // 已真正能发放的完整包数
  packsReadyToIssue: number;
  // 含在途承诺时未来可达到的整包上限
  packsCoveredByCommitments: number;
  openPacks: number;
  lines: {
    line: string;
    article: string;
    perPack: number;
    requested: number;
    receivedEquivalent: number;
    receivedCanonical: number;
    receivedAlternativeEquivalent: number;
    committedEquivalent: number;
    looseEquivalent: number;
    replenishNeeded: number;
    shortOfPromise: number;
  }[];
}

export interface LooseSubstitute {
  shipment: string;
  line: string;
  lot: string;
  article: string;
  alternative: string;
  ratio: number;
  loosePhysical: number;
}

function equivalentAccepted(shipment: Shipment, demandLine: string): { total: number; alternative: number } {
  let total=0;
  let alternative=0;
  for (const portion of shipment.lines) {
    if (portion.demandLine!==demandLine) {
      continue;
    }
    const ratio=portion.substitute?.ratio??1;
    total+=portion.accepted/ratio;
    if (portion.substitute) {
      alternative+=portion.accepted/ratio;
    }
  }
  return {total,alternative};
}

export function kitProgress(book: Book, demand: Demand): KitProgress | null {
  if (!demand.kit) {
    return null;
  }
  const shipments=[...book.shipments.values()].filter(item=>item.demand===demand.id);
  const rows: LineProgress[]=demand.lines.map(line=>{
    let receivedEquivalent=0;
    let receivedAlternativeEquivalent=0;
    for (const shipment of shipments) {
      const accepted=equivalentAccepted(shipment,line.id);
      receivedEquivalent+=accepted.total;
      receivedAlternativeEquivalent+=accepted.alternative;
    }
    const promisedEquivalent=line.committed;
    return {
      line,
      receivedEquivalent,
      receivedAlternativeEquivalent,
      consumedEquivalent:0,
      looseEquivalent:receivedEquivalent,
      promisedEquivalent,
      replenishNeeded:Math.max(0,line.requested-receivedEquivalent-promisedEquivalent),
    };
  });
  // 能组齐的完整包数受限于每行已签收折算量（散件不能跨品项凑数）
  const packsReadyToIssue=Math.min(...rows.map(row=>Math.floor(row.receivedEquivalent/row.line.perPack!)));
  // 含在途承诺时，未来可达到的整包上限
  const packsCoveredByCommitments=Math.min(...rows.map(row=>
    Math.floor((row.receivedEquivalent+row.promisedEquivalent)/row.line.perPack!)));
  for (const row of rows) {
    row.consumedEquivalent=packsReadyToIssue*row.line.perPack!;
    row.looseEquivalent=row.receivedEquivalent-row.consumedEquivalent;
  }
  const openPacks=demand.kit.packs-packsReadyToIssue;
  return {
    kitId:demand.kit.id,
    requestedPacks:demand.kit.packs,
    perPack:Object.fromEntries(demand.lines.map(line=>[line.id,line.perPack!])),
    packsReadyToIssue,
    packsCoveredByCommitments,
    openPacks,
    lines:rows.map(row=>({
      line:row.line.id,
      article:row.line.article,
      perPack:row.line.perPack!,
      requested:row.line.requested,
      receivedEquivalent:row.receivedEquivalent,
      receivedCanonical:row.receivedEquivalent-row.receivedAlternativeEquivalent,
      receivedAlternativeEquivalent:row.receivedAlternativeEquivalent,
      committedEquivalent:row.promisedEquivalent,
      looseEquivalent:row.looseEquivalent,
      replenishNeeded:row.replenishNeeded,
      shortOfPromise:Math.max(0,row.line.requested-row.receivedEquivalent-row.promisedEquivalent),
    })),
  };
}

// 已签收但尚未组进整包的替代实物，按批号列出，供接收点核对“留待补齐的实物”
export function looseSubstituteLots(book: Book, demand: Demand): LooseSubstitute[] {
  if (!demand.kit) {
    return [];
  }
  const progress=kitProgress(book,demand)!;
  const remainingLoose=new Map(progress.lines.map(row=>[row.line,row.looseEquivalent]));
  const out:LooseSubstitute[]=[];
  const shipments=[...book.shipments.values()].filter(s=>s.demand===demand.id)
    .sort((a,b)=>a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id,'en'));
  for (const shipment of shipments) {
    for (const portion of shipment.lines) {
      if (!portion.substitute || portion.accepted===0) {
        continue;
      }
      const looseEquivalent=remainingLoose.get(portion.demandLine)??0;
      if (looseEquivalent<=0) {
        continue;
      }
      const physical=Math.min(portion.accepted,looseEquivalent*portion.substitute.ratio);
      remainingLoose.set(portion.demandLine,looseEquivalent-physical/portion.substitute.ratio);
      out.push({
        shipment:shipment.id,
        line:portion.demandLine,
        lot:portion.lot,
        article:portion.substitute.article,
        alternative:portion.substitute.alternative,
        ratio:portion.substitute.ratio,
        loosePhysical:physical,
      });
    }
  }
  return out;
}
