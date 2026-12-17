import PostalMime from 'postal-mime';
import {extractWeeklyEvents} from './weekly-xlsx.js';
import {readWeeklyMail} from './weekly-mail-reader.js';
const calendarId='ansan3work031@gmail.com';
const senders=['sangnokadm@korea.kr','danwongu@korea.kr'];
const mailbox='ansan3work031@naver.com';
const normalize=s=>String(s||'').replace(/\[[^\]]*\]/g,'').replace(/\s+/g,'').replace(/^(일동|이동|성포동)/,'').trim();
const error=s=>{throw Object.assign(Error(s),{status:409});};
export async function eventKey(e){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode([calendarId,e.dong,e.start,normalize(e.title)].join('|')));return 'moida'+Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');}
const comparableTitle = title => normalize(title).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
export function duplicateEvent(event, existing) {
  const title = comparableTitle(event.title);
  return !!title && existing.some(item => item.status !== 'cancelled' &&
    Date.parse(item.start?.dateTime) === Date.parse(event.start) &&
    comparableTitle(item.summary) === title);
}
async function schema(db){await db.prepare('CREATE TABLE IF NOT EXISTS weekly_mail_jobs(uid TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,since_at INTEGER NOT NULL,next_at INTEGER NOT NULL DEFAULT 0,last_at INTEGER,status TEXT,summary TEXT)').run();await db.prepare('CREATE TABLE IF NOT EXISTS weekly_mail_events(uid TEXT NOT NULL,event_key TEXT NOT NULL,event_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(uid,event_key))').run();}

const cityOrigin='https://ansan.go.kr';
function cityBulletins(html){
 const found=new Map();
 for(const m of html.matchAll(/<a\b[^>]*onclick\s*=\s*["']fnGoDetail\(\s*(\d{5,12})\s*\);\s*return false;["'][^>]*>\s*\(본청\)\s*주간행사계획\s*\(\s*(20\d{2})\s*\.\s*(\d{1,2})\s*\.\s*(\d{1,2})\s*\./gi)){
  const date=m[2]+'-'+m[3].padStart(2,'0')+'-'+m[4].padStart(2,'0');
  if(!found.has(date)||Number(m[1])>Number(found.get(date)))found.set(date,m[1]);
 }
 return [...found.entries()].sort((a,b)=>b[0].localeCompare(a[0]));
}
async function cityResponse(url, limit, fetcher){
 const r=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(9000)});
 if(!r.ok||!r.body)throw Error('본청 공개 자료 조회 실패');
 const reader=r.body.getReader();let total=0;const chunks=[];
 try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>limit)throw Error('본청 공개 자료 크기 제한');chunks.push(value);}}finally{await reader.cancel();}
 const result=new Uint8Array(total);let offset=0;for(const part of chunks){result.set(part,offset);offset+=part.byteLength;}return result;
}
export async function readPublicCityEvents(now=Date.now(), fetcher=fetch){
 const list=new URL('/www/common/bbs/selectPageListBbs.do?bbs_code=B0214',cityOrigin);
 const decode=bytes=>new TextDecoder().decode(bytes);
 const posts=cityBulletins(decode(await cityResponse(list,2000000,fetcher)));
 if(!posts.length)throw Error('본청 주간행사 공고 형식을 확인할 수 없습니다.');
 const day=86400000;let warnings=0;const events=[];
 const eligible=posts.filter(([date])=>{const t=Date.parse(date+'T00:00:00+09:00');return t+7*day>now&&t<=now+10*day;}).slice(0,2);
 for(const [date,id] of eligible){
  try{
   const source=new URL('/www/common/bbs/selectBbsDetail.do?bbs_code=B0214&bbs_seq='+id,cityOrigin);
   const html=decode(await cityResponse(source,2000000,fetcher));
   const candidates=[...html.matchAll(/<a\b[^>]*onclick="fnFileDownLoad\('([0-9A-Za-z]{10,48})'\);\s*return false;"[^>]*>[\s\S]{0,500}?<\/a>/gi)].filter(m=>/\.xlsx\b/i.test(m[0]));
   if(candidates.length!==1)throw Error('본청 엑셀 첨부가 하나가 아닙니다.');
   const download=new URL('/common/file/FileDown.do?file_id='+candidates[0][1],cityOrigin);
   const bytes=await cityResponse(download,5000000,fetcher);
   if(bytes[0]!==80||bytes[1]!==75||bytes[2]!==3||bytes[3]!==4)throw Error('본청 엑셀 형식 오류');
   const parsed=extractWeeklyEvents(bytes,'(본청)주간행사계획.xlsx');
   if(!parsed.recognized)throw Error('본청 엑셀 내용을 확인할 수 없습니다.');
   warnings+=parsed.warnings;
   const start=Date.parse(date+'T00:00:00+09:00');
   events.push(...parsed.events.filter(e=>{const timestamp=Date.parse(e.start);return e.dong==='안산시'&&timestamp>=now&&timestamp>=start&&timestamp<start+7*day;}).map(e=>({...e,source:source.href})));
  }catch{warnings++;}
 }
 return {events,warnings,checked:eligible.length};
}

export function createWeeklyAutomation({decrypt,google,connect,readMail=readWeeklyMail}){
 async function access(env,uid){const row=await env.AGENT_DB.prepare('SELECT * FROM naver_mail_connections WHERE uid=?').bind(uid).first();if(!row||row.mailbox!==mailbox)error('ansan3work031@naver.com 네이버 연결을 먼저 확인해 주세요.');const credentials=JSON.parse(await decrypt(env,row.cipher,row.iv));if(credentials.uid!==uid||credentials.mailbox!==mailbox)error('메일 소유자 확인 실패');const g=await google(env,uid);const target=await g.api('https://www.googleapis.com/calendar/v3/users/me/calendarList/'+encodeURIComponent(calendarId),{allowNotFound:true});if(!target||!['owner','writer','writerWithoutPrivateAccess'].includes(target.accessRole))error('ansan3work031@gmail.com 캘린더 쓰기 권한이 필요합니다. 해당 캘린더를 모이다에 연결된 구글 계정과 공유하고 일정 변경 권한을 부여해 주세요.');return {credentials,g};}
 async function run(env,job){const db=env.AGENT_DB;let created=0,skipped=0;
 try{const {credentials,g}=await access(env,job.uid);const since=new Date(Math.max(job.since_at,Date.now()-7*86400000));const imapDate=since.getUTCDate()+'-'+['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][since.getUTCMonth()]+'-'+since.getUTCFullYear();const raw=await readMail({...credentials,connect:await connect(),since:imapDate,senders});const events=[];let warnings=0;
 for(const bytes of raw){const mail=await PostalMime.parse(bytes);if(!senders.includes(String(mail.from?.address||'').toLowerCase()))continue;if(!/주간.*행사|행사.*계획/.test(mail.subject||''))continue;if(!mail.date||Date.parse(mail.date)<job.since_at)continue;
 let found = false;
 for (const attachment of mail.attachments || []) {
   if (!/\.xlsx$/i.test(attachment.filename || '')) continue;
   try {
     const parsed = extractWeeklyEvents(attachment.content, attachment.filename);
     found ||= parsed.recognized;
     warnings += parsed.warnings;
     events.push(...parsed.events.map(event => ({...event, source: (mail.subject || '') + ' / ' + attachment.filename})));
   } catch {
     warnings++;
   }
 }
 if (!found) warnings++;
 }
 let citySummary='본청 공개 자료 확인 실패';
 try{const city=await readPublicCityEvents();citySummary=city.checked?`본청 공고 ${city.checked}건 · 일정 후보 ${city.events.length}건`:'본청 최신 공고 없음';if(city.warnings)citySummary+=` · 본청 확인 필요 ${city.warnings}건`;warnings+=city.warnings;events.push(...city.events);}catch{warnings++;}
 // Prefer the more specific district record when both attachments cover the same event.
 events.sort((left, right) => Number(left.dong === '안산시') - Number(right.dong === '안산시'));
 const existingByDate = new Map();
 for(const e of events){if(Date.parse(e.start)<Date.now())continue;const id=await eventKey(e);if(await db.prepare('SELECT event_id FROM weekly_mail_events WHERE uid=? AND event_key=?').bind(job.uid,id).first()){skipped++;continue;}
 const base='https://www.googleapis.com/calendar/v3/calendars/'+encodeURIComponent(calendarId)+'/events';
 if (!existingByDate.has(e.date)) {
   const query = new URLSearchParams({timeMin:e.date+'T00:00:00+09:00',timeMax:new Date(Date.parse(e.date+'T00:00:00+09:00')+86400000).toISOString(),singleEvents:'true',maxResults:'250'});
   const items = [];
   do {
     const page = await g.api(base + '?' + query);
     items.push(...(page.items || []));
     if (!page.nextPageToken) break;
     query.set('pageToken', page.nextPageToken);
   } while (true);
   existingByDate.set(e.date, items);
 }
 const existing = existingByDate.get(e.date);
 const match = existing.find(item => duplicateEvent(e, [item]));
 let savedId;
 if(match){skipped++;savedId=match.id;}
 else {const prior=await g.api(base+'/'+id,{allowNotFound:true});if(prior?.id){savedId=prior.id;skipped++;}else {const end=new Date(Date.parse(e.start)+3600000).toISOString();const body={id,summary:'['+e.dong+'] '+e.title,location:e.location,description:e.description+'\n\n종료 시각 미정 — 캘린더상 임시 1시간.\n출처: '+e.source,start:{dateTime:e.start,timeZone:'Asia/Seoul'},end:{dateTime:end,timeZone:'Asia/Seoul'},extendedProperties:{private:{moidaWeekly:'1'}}};const result=await g.api(base+'?sendUpdates=none',{method:'POST',body:JSON.stringify(body)});if(!result.id)throw Error('일정 생성 결과 미확인');savedId=result.id;created++;}}
 if (!match) existing.push({id:savedId, summary:'['+e.dong+'] '+e.title, start:{dateTime:e.start}});
 await db.prepare('INSERT OR IGNORE INTO weekly_mail_events VALUES(?,?,?,?)').bind(job.uid,id,savedId,Date.now()).run();}
 await db.prepare('UPDATE weekly_mail_jobs SET last_at=?,status=?,summary=? WHERE uid=?').bind(Date.now(),warnings?'needs_review':'ok',`등록 ${created}건 · 중복 ${skipped}건`+(warnings?` · 확인 필요 ${warnings}건`:'')+' · '+citySummary,job.uid).run();
 }catch(e){await db.prepare('UPDATE weekly_mail_jobs SET last_at=?,status=?,summary=? WHERE uid=?').bind(Date.now(),'error',String(e.message||'실행 오류').slice(0,350),job.uid).run();}
 }
 return {
 async route({env,uid,request,body={}}){const db=env.AGENT_DB;await schema(db);if(request.method==='POST'){if(body.action==='enable'){await access(env,uid);await db.prepare('INSERT INTO weekly_mail_jobs(uid,enabled,since_at,next_at,status) VALUES(?,1,?,0,?) ON CONFLICT(uid) DO UPDATE SET enabled=1,next_at=0,status=excluded.status').bind(uid,Date.now(),'waiting').run();}else if(body.action==='run'){const job=await db.prepare('SELECT * FROM weekly_mail_jobs WHERE uid=? AND enabled=1').bind(uid).first();if(!job)error('서버 자동화를 먼저 켜 주세요.');const lock=await db.prepare("UPDATE weekly_mail_jobs SET next_at=?,status='running' WHERE uid=? AND status!='running'").bind(Date.now()+3600000,uid).run();if(lock.meta?.changes!==1)error('이미 확인 중입니다.');await run(env,job);}else if(body.action==='disable')await db.prepare('UPDATE weekly_mail_jobs SET enabled=0,status=? WHERE uid=?').bind('paused',uid).run();else error('지원하지 않는 요청');}const job=await db.prepare('SELECT enabled,since_at,next_at,last_at,status,summary FROM weekly_mail_jobs WHERE uid=?').bind(uid).first();return {ok:true,job,mailbox,calendarId,senders,dongs:['일동','이동','성포동'],intervalMinutes:60};},
 async tick(env){if(!env.AGENT_DB)return;const db=env.AGENT_DB;await schema(db);const jobs=await db.prepare('SELECT * FROM weekly_mail_jobs WHERE enabled=1 AND next_at<=? LIMIT 3').bind(Date.now()).all();for(const job of jobs.results||[]){const lock=await db.prepare('UPDATE weekly_mail_jobs SET next_at=?,status=? WHERE uid=? AND enabled=1 AND next_at=?').bind(Date.now()+3600000,'running',job.uid,job.next_at).run();if(lock.meta?.changes===1)await run(env,job);}}
 };
}
