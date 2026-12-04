
import type { Command } from '../contracts/commands.js';
import type { Book, Context, Substitution } from '../contracts/model.js';
import { check } from '../shared.js';
import { lookup, outlet } from './inventory.js';

type Register=Extract<Command,{type:'substitution.register'}>;
type Toggle=Extract<Command,{type:'substitution.toggle'}>;

export function registerSubstitution(context: Context, command: Register): Substitution {
  const {book,at}=context;
  check(!book.substitutions.has(command.substitution),'ALREADY_EXISTS','替代品认可编号已使用');
  const site=outlet(book,command.destination);
  const article=lookup(book.articles,command.article,'物资');
  const alternative=lookup(book.articles,command.alternative,'替代物资');
  check(article.id!==alternative.id,'INVALID_INPUT','替代品必须是与原物资不同的规格',400);
  // 认可关系按接收点的发放类别（destination group）登记，与批号用途筛选口径一致
  const group=site.destination;
  check(![...book.substitutions.values()].some(item=>item.destination===group
    && item.article===article.id && item.alternative===alternative.id),
    'DUPLICATE_ENTRY','该接收类别对这一物资已认可相同的替代规格');
  const item: Substitution={
    id:command.substitution,
    destination:group,
    article:article.id,
    alternative:alternative.id,
    ratio:command.ratio,
    approvedAt:at,
    enabled:true,
  };
  book.substitutions.set(item.id,item);
  context.emit('substitution.register',item.id,[site.id,article.id,alternative.id],{
    destination:group,article:article.id,alternative:alternative.id,ratio:item.ratio,
  });
  return item;
}

export function toggleSubstitution(context: Context, command: Toggle): Substitution {
  const item=lookup(context.book.substitutions,command.substitution,'替代品认可');
  check(item.enabled!==command.enabled,'NO_CHANGE','替代品状态已经一致');
  item.enabled=command.enabled;
  context.emit('substitution.toggle',item.id,[item.destination,item.article,item.alternative],{
    enabled:item.enabled,
  });
  return item;
}

export function activeSubstitutions(book: Book, destination: string, article: string): Substitution[] {
  return [...book.substitutions.values()]
    .filter(item=>item.enabled && item.destination===destination && item.article===article)
    .sort((a,b)=>a.ratio-b.ratio || a.id.localeCompare(b.id,'en'));
}
