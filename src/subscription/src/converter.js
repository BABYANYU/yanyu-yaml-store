import {Base64} from 'js-base64';
import {parseDocument,stringify,visit,isAlias} from 'yaml';
import PARSERS from '../vendor/sub-store/core/proxy-utils/parsers/index.js';
import SurgeProducer from '../vendor/sub-store/core/proxy-utils/producers/surge.js';
import MihomoProducer from '../vendor/sub-store/core/proxy-utils/producers/clashmeta.js';
import {lastParse} from '../vendor/normalizer.js';

const MAX_BYTES=1024*1024, MAX_NODES=2000, MAX_DEPTH=64;
const supported=new Set(['ss','ssr','vmess','vless','trojan','anytls','hysteria2','hysteria','tuic','socks5','http','snell','wireguard']);
const blocked=new Set(['__proto__','prototype','constructor']);
// Surge built-in policy names may not be redefined as node names.
const RESERVED=new Set(['DIRECT','REJECT','REJECT-DROP','REJECT-NO-DROP','REJECT-TINYGIF','CELLULAR','CELLULAR-ONLY','HYBRID','NO-HYBRID','Proxy']);
// Fields the Surge producer writes without surrounding quotes.
const UNQUOTED=new Set(['ws-opts.path','ws-opts.headers','grpc-opts.grpc-service-name','xhttp-opts.path','uuid','token','reality-opts.short-id','reality-opts.public-key','obfs','obfs-password','plugin-opts.password','plugin-opts.host','obfs-opts.password','obfs-opts.host','servername','test-url']);
// Boolean-like parameters the Surge producer writes inline; a string value can smuggle another option.
const BOOL_FIELDS=new Set(['tfo','udp','tls','skip-cert-verify','reuse','block-quic','ecn','hybrid','vmess-aead','ws','ws-http-upgrade','grpc','xhttp','xudp','tls-fingerprint','udp-relay']);
export class ConversionError extends Error{constructor(message){super(message);this.name='ConversionError'}}
function bad(message){throw new ConversionError(message)}
function checkTree(obj,depth=0){
 if(depth>20)bad('配置嵌套过深');
 if(typeof obj==='string'&&/[\r\n\u0000-\u001f\u007f\u2028\u2029]/u.test(obj))bad('节点参数含控制字符，请检查来源');
 if(obj&&typeof obj==='object'){for(const [k,v] of Object.entries(obj)){if(blocked.has(k))bad('来源含不安全字段');checkTree(v,depth+1)}}
}
// yaml's flow parser costs superlinearly in nesting depth: a few hundred KB of
// "proxies: [[[[…" burns seconds of CPU before it reports a syntax error, which
// freezes the page. Reject deep nesting with one linear pass first. Openers inside
// quoted scalars are counted too (a quoted scalar never balances 64 of them), so the
// scan cannot be sidestepped with quotes.
function assertShallow(raw){
 let depth=0;
 for(let i=0;i<raw.length;i+=1){
  const c=raw.charCodeAt(i);
  if(c===91||c===123)depth+=1;else if(c===93||c===125)depth-=1;
  if(depth>MAX_DEPTH)bad('配置嵌套过深');
 }
}
function yamlLoad(raw){
 assertShallow(raw);
 const doc=parseDocument(raw,{uniqueKeys:true,merge:false,logLevel:'silent'});
 if(doc.errors.length)bad('YAML 格式错误或键名重复');
 visit(doc,{Node(_,node){if(isAlias(node)||node.anchor)bad('请展开 YAML 引用后再转换')}});
 return doc.toJS({maxAliasCount:0});
}
// Snell links have several encodings. Only decode opaque credentials when
// explicitly tagged or when the decoded payload identifies its own version.
function snellLink(line){
 const fail=()=>bad('Snell 链接格式或参数无效');
 try{
  const [,authority,tail]=line.match(/^snell:\/\/([^?#]*)(.*)$/i);
  let peer=authority,secret,version;
  if(!peer.includes('@')&&!peer.includes(':')){
   peer=Base64.decode(peer);
   if(peer.includes('\uFFFD')||!peer.includes('@')||/[?#\s]/.test(peer))fail();
  }
  const at=peer.lastIndexOf('@');
  const url=new URL('snell://'+peer.slice(at+1)+tail);
  if(!url.port||peer.includes('\\')||!['','/'].includes(url.pathname))fail();
  const q=url.searchParams;
  for(const k of q.keys()){
   if(!['psk','version','v','mode','userkey','obfs','obfs-host','udp','tfo','encoding','remarks'].includes(k)||q.getAll(k).length!==1)fail();
  }
  if(at>=0){
   if(q.has('psk'))fail();
   secret=decodeURIComponent(peer.slice(0,at));
   if(q.has('encoding')&&q.get('encoding')!=='base64')fail();
   if(q.has('encoding')){
    if(!Base64.isValid(secret))fail();
    secret=Base64.decode(secret);
    if(secret.includes('\uFFFD'))fail();
   }
   else if(/^[a-zA-Z0-9+/_-]+=*$/.test(secret)){
    const decoded=Base64.decode(secret);
    if(/^[1-6]:/.test(decoded)&&!decoded.includes('\uFFFD'))secret=decoded;
   }
   if(/^[1-6]:/.test(secret)){version=secret[0];secret=secret.slice(2)}
  }else secret=q.get('psk');
  const versions=[version,q.get('version'),q.get('v')].filter(v=>v!=null);
  if(new Set(versions).size>1||!secret)fail();
  const n={type:'snell',name:decodeURIComponent(url.hash.slice(1))||q.get('remarks')||url.hostname,
   server:url.hostname,port:Number(url.port),psk:secret,version:Number(versions[0]??1)};
  for(const k of ['mode','userkey'])if(q.has(k))n[k]=q.get(k);
  for(const k of ['udp','tfo'])if(q.has(k)){
   if(!/^(true|false|1|0)$/.test(q.get(k)))fail();
   n[k]=['true','1'].includes(q.get(k));
  }
  if(q.has('obfs-host')&&!q.has('obfs'))fail();
  if(q.has('obfs')&&q.get('obfs')!=='none'){
   if(!['tls','http'].includes(q.get('obfs')))fail();
   n['obfs-opts']={mode:q.get('obfs')};
   if(q.has('obfs-host'))n['obfs-opts'].host=q.get('obfs-host');
  }
  return lastParse(n);
 }catch{fail()}
}

// The bundled Surge parser ignores userkey. Read it only as a separate
// parameter, never from the inside of a quoted password.
function snellFields(n,line){
 if(n.type!=='snell'||!/^[^,]+= *snell\s*,/i.test(line))return n;
 let start=0,quoted=false;
 for(let i=0;i<=line.length;i++){
  if(line[i]==='"')quoted=!quoted;
  if(i!==line.length&&(quoted||line[i]!==','))continue;
  const part=line.slice(start,i).trim();
  start=i+1;
  if(!/^userkey\s*=/i.test(part))continue;
  const value=part.slice(part.indexOf('=')+1).trim();
  if(n.userkey!=null||!/^(?:"[^"]+"|[^"\s]+)$/.test(value))bad('Snell userkey 格式无效或重复');
  n.userkey=value.startsWith('"')?value.slice(1,-1):value;
 }
 if(quoted)bad('Snell 参数引号未闭合');
 return n;
}
function parseOne(line,index){
 if(line.length>32768)bad(`第 ${index+1} 行过长`);
 if(/^snell:\/\//i.test(line))return snellLink(line);
 const ss22=/^ss2022:\/\//i.test(line);
 if(ss22)line='ss:'+line.slice(7);
 for(const parser of PARSERS){
  let matches=false;
  try{matches=parser.test(line)}catch{matches=false}
  if(!matches)continue;
  let n;
  try{n=lastParse(parser.parse(line))}catch{continue}
  if(ss22&&(n.type!=='ss'||!n.cipher?.startsWith('2022-')))bad('SS2022 链接加密方式不符');
  return snellFields(n,line);
 }
 bad(`第 ${index+1} 个节点格式无效或协议暂不支持`);
}
export function parseInput(text){return parseSource(text,parseOne)}
function parseSource(text,handle){
 let raw=String(text).replace(/^\uFEFF/,'').trim();
 if(!raw)bad('请填写订阅内容');if(new TextEncoder().encode(raw).length>MAX_BYTES)bad('每个来源最多 1 MiB');
 if(!raw.includes('://')&&!raw.includes(':')&&/^[A-Za-z0-9+/_=\s-]+$/.test(raw)){
   try{raw=Base64.decode(raw.replace(/\s/g,''))}catch{bad('Base64 订阅编码无效')}
 }
 if(new TextEncoder().encode(raw).length>MAX_BYTES)bad('解码后来源过大');
 let nodes;
 if(/^\s*(?:proxies\s*:|\[\s*\{|\{\s*"?proxies|-[ \t]+(?:\{|name:))/m.test(raw)){
   const data=yamlLoad(raw);nodes=Array.isArray(data)?data:data?.proxies;
   if(!Array.isArray(nodes))bad('配置缺少内联 proxies 节点');
   if(nodes.length>MAX_NODES)bad("节点数量最多 2000 个");
   nodes=nodes.map((p,i)=>{checkTree(p);return handle(JSON.stringify(p),i)});
 }else{
   let lines=raw.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
   if(lines.some(s=>/^\[Proxy\]$/i.test(s))){let section='';lines=lines.filter(s=>{if(/^\[.*\]$/.test(s)){section=s.toLowerCase();return false}return section==='[proxy]'&&!s.startsWith('#')});}
   else lines=lines.filter(s=>!s.startsWith('#'));
   // Check the count before parsing: a 1 MiB body of short lines otherwise runs every
   // protocol parser on hundreds of thousands of lines before the limit applies.
   if(lines.length>MAX_NODES)bad(`节点数量最多 ${MAX_NODES} 个`);
   nodes=lines.map(handle);
 }
 if(!nodes.length)bad('没有找到可转换的节点；外部 provider 请先导出节点内容');
 if(nodes.length>MAX_NODES)bad(`节点数量最多 ${MAX_NODES} 个`);
 return nodes;
}
function normalize(p,i){
 const n=structuredClone(p);checkTree(n);
 n.type=String(n.type||'').toLowerCase();if(n.type==='hy2')n.type='hysteria2';
 if(!supported.has(n.type))bad(`第 ${i+1} 个节点协议不支持`);
 n.server=String(n.server||'').replace(/^\[|\]$/g,'');n.port=Number(n.port);
 if(!n.server||/[\s,=;"'|\[\]\/\\?#]/u.test(n.server)||!Number.isInteger(n.port)||n.port<1||n.port>65535)bad(`第 ${i+1} 个节点缺少有效地址或端口`);
 if(n.uuid&&/[\s,=;"'|\r\n]/u.test(String(n.uuid)))bad(`第 ${i+1} 个节点用户 ID 含配置分隔符`);
 n.name=String(n.name||`节点 ${i+1}`).trim();if(!n.name||n.name.length>120)bad(`第 ${i+1} 个节点名称无效`);
 // Surge policy/group names have structural delimiters; use explicit safe aliases.
 // A backslash is an escape character in the generated Surge line, so "A\\" followed
 // by ", B" in the group would read as an escaped comma and merge two policies.
 n.name=n.name.replace(/[\\,=;"'\[\]|#]/g,' ').replace(/\s+/g,' ').trim()||`节点 ${i+1}`;
 if(RESERVED.has(n.name))n.name+=' 节点';
 if(['vless','vmess'].includes(n.type)){if(!n.uuid)bad(`第 ${i+1} 个节点缺少用户 ID`);n.network ||= 'tcp';n.sni ||= n.servername;}
 if(['trojan','anytls','hysteria2','tuic'].includes(n.type))n.tls=true;
 if(n.type==='trojan')n.network ||= 'tcp';
 if(n.type==='vmess'){n.cipher ||= 'auto';n.alterId ??= 0;}
 if(n['reality-opts']){
   if(n.type!=='vless')bad(`第 ${i+1} 个节点的 REALITY 组合不受支持`);
   const r=n['reality-opts'];if(typeof r['public-key']!=='string'||!r['public-key'])bad('REALITY 公钥缺失');
   if(r['short-id']!==undefined&&(typeof r['short-id']!=='string'||!/^(?:[0-9a-fA-F]{2}){0,8}$/.test(r['short-id'])))bad('REALITY short-id 必须是带引号的十六进制字符串');
   n.tls=true;n['client-fingerprint'] ||= 'chrome';
 }
 if(n.type==='snell'){
  const v=Number(n.version??1);
  if(!Number.isInteger(v)||v<1||v>6)bad('Snell 版本应为 1–6');
  if(typeof n.psk!=='string'&&!Number.isFinite(n.psk))bad('Snell 缺少 PSK');
  n.psk=String(n.psk);
  const size=new TextEncoder().encode(n.psk).length;
  if(!size||(v===6&&(size<12||size>255)))bad('Snell PSK 长度无效，v6 要求 12–255 字节');
  if(n.mode!=null&&(v!==6||!['default','unshaped','unsafe-raw'].includes(n.mode)))bad('Snell 模式与版本不匹配');
  if(n.userkey!=null&&(v!==6||typeof n.userkey!=='string'||!n.userkey.trim()))bad('Snell userkey 仅支持 v6 非空文本');
  if(v===6&&['http','tls'].includes(n['obfs-opts']?.mode))bad('Snell v6 不支持 HTTP/TLS 混淆');
 }
 if(n.type==='tuic'&&n.token&&(n.uuid||n.password))bad('TUIC v4 与 v5 认证字段不能混合');
 // The generated profile contains exactly one select group, so cross-node references cannot survive.
 if(n['dialer-proxy']||n['underlying-proxy'])bad(`第 ${i+1} 个节点依赖其他策略，当前单组模板无法保留该引用`);
 return n;
}
function surgeGuard(n){
 if(n.type==='snell'&&n['obfs-opts']&&!['http','tls'].includes(n['obfs-opts'].mode))bad('Surge 不支持此 Snell 混淆配置');
 if(n.type==='ssr'||n.type==='hysteria'||n.type==='wireguard')bad(`节点“${n.name}”暂不支持输出 Surge`);
 if(n['ech-opts']||n.smux||n['dialer-proxy']||n['underlying-proxy'])bad(`节点“${n.name}”含依赖其他策略或目标不兼容参数`);
 if(n.type==='anytls'&&(n.plugin||n['plugin-opts']||n['shadow-tls-opts']||n['restls-opts']||n['jls-opts']))bad(`节点“${n.name}”的 TLS 伪装插件在 Surge 无等值配置`);
 if(n.type==='anytls'&&(n['reality-opts']||['idle-session-check-interval','idle-session-timeout','min-idle-session','client-metadata'].some(k=>n[k]!==undefined)))bad(`节点“${n.name}”的 AnyTLS 会话参数在 Surge 无等值配置`);
 if(n.type==='hysteria2'&&n.obfs==='salamander')bad(`节点“${n.name}”使用的 Salamander 混淆未在 Surge iOS 文档中提供支持`);
 if(n.type==='vless'&&n.network==='grpc'&&n.flow)bad(`节点“${n.name}”不能同时使用 gRPC 和 Vision`);
 if(n['xhttp-opts']?.['download-settings'])bad(`节点“${n.name}”的 XHTTP 分离下载配置不受 Surge 支持`);
 if(n.type==='vless'&&['xtls-rprx-vision','xtls-rprx-vision-udp443'].includes(n.flow)===false&&n.flow)bad(`节点“${n.name}”的 flow 取值不受支持`);
 // The upstream producer writes many parameters unquoted; structure separators must not reach the profile.
 function walk(v,path){
  if(typeof v==='string'&&path!=='name'){
   if(/[\r\n\u0000-\u001f\u007f\u2028\u2029\\"]/u.test(v))bad(`节点“${n.name}”的参数无法安全写入 Surge`);
   if(UNQUOTED.has(path)&&/[,=]/u.test(v))bad(`节点“${n.name}”的 ${path} 含 Surge 结构分隔符`);
   if(BOOL_FIELDS.has(path)&&!['true','false'].includes(v))bad(`节点“${n.name}”的 ${path} 必须是布尔值`);
  }
  if(v&&typeof v==='object')for(const [k,val]of Object.entries(v))walk(val,path?`${path}.${k}`:k);
 }
 walk(n,'');
}
// Parameters that decide whether the connection is verified and whom it talks to.
const CRITICAL_FIELDS=['skip-cert-verify','tls','sni','servername','server','port','password','uuid','token','encrypt-method','username','underlying-proxy','interface','block-quic','obfs','obfs-password'];
// Re-read the produced line and refuse any option the source did not ask for.
function verifySurgeLine(node,line){
 let parsed;
 try{parsed=parseOne(line,0)}catch{bad(`节点“${node.name}”的输出无法被解析，已停止导出`)}
 const field=(n,key)=>key.startsWith('reality-')?n['reality-opts']?.[key.slice(8)]:n[key];
 const extra={ss:['cipher'],snell:['psk','version','mode','userkey'],vless:['flow','reality-public-key','reality-short-id']};
 for(const key of [...CRITICAL_FIELDS,'type',...(extra[node.type]||[])]){
  const a=field(node,key),b=field(parsed,key);
  if(a===false&&b===undefined&&['skip-cert-verify','tls'].includes(key))continue;
  if(a===undefined&&b===undefined)continue;
  if(String(a??'')!==String(b??''))bad(`节点“${node.name}”的 ${key} 在输出中发生异常变化`);
 }
 if(parsed['skip-cert-verify']===true&&node['skip-cert-verify']!==true)bad(`节点“${node.name}”的输出被注入了证书校验开关`);
}
// A quoted value must end the parameter: anything but a comma after the closing quote is malformed.
function checkQuoting(line,name){
 for(let p=0;p<line.length;p++){
  if(line[p]!=='"')continue;
  const close=line.indexOf('"',p+1);
  if(close<0)bad(`节点“${name}”的输出引号未闭合`);
  const next=line[close+1];
  if(next!==undefined&&next!==','&&!/\s/u.test(next))bad(`节点“${name}”的输出引号结构异常`);
  p=close;
 }
}
export function convertTexts({target,sources,allowPartial=false}){
 if(!['Surge','Mihomo'].includes(target))bad('仅支持 Surge 或 Mihomo');
 if(!Array.isArray(sources)||!sources.length||sources.length>4)bad('请填写 1–4 个订阅来源');
 const nodes=[],names=new Set(),warnings=[],result=[],lines=[];
 const prod=target==='Surge'?SurgeProducer():MihomoProducer();
 let total=0;
 for(const source of sources)parseSource(source,line=>{
  const i=total++;
  if(total>MAX_NODES)bad('合并后的节点过多');
  try{
   const n=normalize(parseOne(line,i),i);
   const orig=n.name;
   let suffix=2;
   while(names.has(n.name))n.name=orig+' '+suffix++;
   if(target==='Mihomo'){
    const batch=prod.produce([structuredClone(n)],'internal',{});
    if(!Array.isArray(batch)||batch.length!==1)bad('存在 Mihomo 不支持的节点，已停止导出，未静默删除节点');
    result.push(batch[0]);
   }else{
    const session=['idle-session-check-interval','idle-session-timeout','min-idle-session'];
    const omit=allowPartial&&n.type==='anytls'&&session.some(k=>n[k]!==undefined);
    if(omit)for(const key of session)delete n[key];
    surgeGuard(n);
    let output;
    try{output=prod.produce(structuredClone(n),'text',{})}catch{bad('Surge 不支持该协议或参数')}
    if(!output||/[\r\n]/.test(output))bad('节点输出无效');
    checkQuoting(output,n.name);
    verifySurgeLine(n,output);
    lines.push(output);
    if(omit)warnings.push('第 '+(i+1)+' 项将使用 Surge 默认的 AnyTLS 空闲会话设置');
   }
   names.add(n.name);
   nodes.push(n);
  }catch(error){
   if(!allowPartial||!(error instanceof ConversionError))throw error;
   const reason=error.message.replace(/节点“.*”/u,'节点').replace(/^第 \d+ 个节点/,'节点').split('，已停止导出')[0];
   warnings.push('跳过第 '+(i+1)+' 项 · '+reason);
  }
 });
 if(!nodes.length)bad('没有可转换的节点。'+warnings[0]);
 let content;
 if(target==='Mihomo'){
  content=stringify({'mixed-port':7890,'allow-lan':false,mode:'rule','log-level':'info',ipv6:false,dns:{enable:true,nameserver:['223.5.5.5']},proxies:result,'proxy-groups':[{name:'Proxy',type:'select',proxies:result.map(n=>n.name)}],rules:['GEOIP,cn,DIRECT','MATCH,Proxy']},{lineWidth:0});
 }else{
  content=['[General]','dns-server = 223.5.5.5','ipv6 = false','','[Proxy]',...lines,'','[Proxy Group]',`Proxy = select, ${nodes.map(n=>n.name).join(', ')}`,'','[Rule]','GEOIP,CN,DIRECT','FINAL,Proxy',''].join('\n');
 }
 if(new TextEncoder().encode(content).length>4*MAX_BYTES)bad('生成配置过大');
 return {content,count:nodes.length,warnings};
}
export async function convertSources({target,sources,allowPartial=false}){
 const bodies=[];for(const [index,source]of sources.entries()){
  const text=String(source).trim();
  if(/^https?:\/\/[^\s]+$/.test(text)){
   const r=await fetch('/api/fetch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:text}),credentials:'same-origin',cache:'no-store',referrerPolicy:'no-referrer'});
   // The route normally answers JSON, but an edge error page must not surface as a
   // raw SyntaxError from r.json() in the UI.
   let data=null;
   try{data=await r.json()}catch{data=null}
   if(!r.ok||!data||typeof data.text!=='string')bad(typeof data?.message==='string'&&data.message?data.message:`订阅 ${index+1} 读取失败`);
   bodies.push(data.text);
  }else bodies.push(text);
 }
 return convertTexts({target,sources:bodies,allowPartial});
}
