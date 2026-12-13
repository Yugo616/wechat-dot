// No frontend framework or account data is shipped to the phone.
export const remotePage = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>dot 操作页</title><style>
:root{color-scheme:light dark;--ink:#162722;--paper:#fff;--surface:#f1f5f3;--border:#dce4e0;--muted:#596a64;--accent:#176d54;--light:#e4f6ed}
*{box-sizing:border-box}body{max-width:960px;margin:0 auto;background:var(--paper);color:var(--ink);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
header,.row,.tools{display:flex;align-items:center;gap:8px}header{padding:12px 16px}header strong{font-size:21px;letter-spacing:-.7px}header i{width:7px;height:7px;background:#b3bdb9;border-radius:50%;flex:none}body[data-live=true] i{background:#239469}
#status{color:var(--muted);font-size:13px;flex:1;overflow-wrap:anywhere}
button,select,textarea,input{font:inherit;color:inherit;border:1px solid var(--border);border-radius:9px;background:var(--paper);padding:9px 12px;min-height:42px;min-width:0}button{white-space:nowrap;cursor:pointer;touch-action:manipulation}button[disabled]{opacity:.48;cursor:default}button.primary{background:#176d54;color:white;border-color:#176d54}
button:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:1px}button[aria-pressed=true]{background:var(--light);color:var(--accent);border-color:var(--accent)}
#end{font-size:14px;padding:7px 14px;min-height:38px}#resume{margin:0 14px 12px}
#tabs{display:block;width:calc(100% - 28px);margin:0 14px 12px;text-overflow:ellipsis}
#task{padding:16px 18px 14px}h1{font-size:23px;line-height:1.32;letter-spacing:-.4px;margin:0 0 7px;overflow-wrap:anywhere}p{margin:0;color:var(--muted);font-size:14px}
#preview{margin-top:18px;border:0;border-radius:0;border-top:1px solid var(--border);padding:14px 0 4px;font-size:14px;text-align:left;color:var(--muted);width:100%}
#preview:after{content:'⌄';float:right;font-size:19px;line-height:16px}#preview[aria-expanded=true]:after{transform:rotate(180deg)}
#choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(135px,100%),1fr));gap:10px;margin-top:17px}
#choices button{font-size:16px;font-weight:600;white-space:normal;overflow-wrap:anywhere;min-height:50px;background:var(--light);color:var(--accent);border:1px solid color-mix(in srgb,var(--accent) 24%,transparent)}
#choices button:active{background:var(--accent);color:var(--paper)}
main{background:var(--surface);border:1px solid var(--border);border-radius:12px;max-height:60vh;overflow:auto;overscroll-behavior:contain;margin:0 14px}
main.zoom{border-radius:0;margin:0}
#screen{display:block;width:100%;height:auto;margin:auto;touch-action:pinch-zoom;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
main.zoom #screen{width:200%;touch-action:pan-x pinch-zoom}main.drag #screen{touch-action:pinch-zoom}
#hint{padding:60px 18px;text-align:center;color:var(--muted)}
footer,aside{padding:14px;display:grid;gap:12px}aside{background:var(--light);margin:16px;border-radius:12px}aside .row button{flex:1}aside p{color:var(--ink);font-size:17px}
.tools{justify-content:space-between;gap:5px}.tools button{flex:1;padding:8px 4px;font-size:14px;border:1px solid transparent;background:var(--surface)}.tools button[aria-pressed=true]{color:var(--accent);background:var(--light);border-color:var(--accent)}
textarea{display:block;flex:1;width:100%;resize:vertical;font-size:16px;line-height:22px;min-height:44px}textarea::placeholder{font-size:14px;color:var(--muted)}
.row.entry{align-items:end}.entry button{min-height:44px}#keys{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}#keys button{font-size:13px}
#help{font-size:13px;line-height:1.5}#text{min-width:0}
small{font-size:13px;color:var(--muted)}#file{width:100%;margin-top:6px}#dialogText{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
[hidden]{display:none!important}
@media(prefers-color-scheme:dark){:root{--ink:#eef5f2;--paper:#171b1a;--surface:#262d2b;--border:#414c47;--muted:#b0bdb8;--light:#183f34;--accent:#86dbbd}}
</style></head><body>
<header><strong>dot</strong><i></i><span id="status" role="status">正在连接…</span><button id="end">结束操作</button></header>
<button id="resume" class="primary" hidden>继续操作</button>
<select id="tabs" aria-label="标签页" hidden></select>
<section id="task" hidden><h1 id="task-title"></h1><p id="guide"></p><div id="choices" hidden></div><button id="preview" aria-expanded="false" aria-controls="view" hidden>查看电脑画面</button></section>
<aside id="dialog" hidden><p id="dialogText"></p><textarea id="prompt" aria-label="弹窗输入" hidden></textarea><div class="row"><button id="dialogNo">取消</button><button id="dialogYes" class="primary">确定</button></div></aside>
<main id="view"><div id="hint">正在获取电脑上的 dot 画面…</div><img id="screen" alt="dot 当前画面" draggable="false" hidden></main>
<footer id="tools" hidden>
<div id="upload" hidden><label>选择要上传的文件<input id="file" type="file"></label></div>
<div class="row entry" id="entry" hidden><textarea rows="1" id="text" aria-label="输入文字" placeholder="写下要填入的内容"></textarea><button id="send" class="primary">填入</button></div>
<div class="tools"><button id="zoom" aria-pressed="false">放大画面</button><button id="type" aria-expanded="false">输入文字</button><button id="more" aria-expanded="false" aria-controls="keys">更多操作</button></div>
<div id="keys" hidden><button id="back">返回</button><button id="drag" aria-pressed="false">拖动</button><button data-key="Enter">回车</button><button data-key="Backspace">删除</button><button data-key="Escape">Esc</button><button data-key="Tab">Tab</button><button data-key="ArrowLeft">←</button><button data-key="ArrowRight">→</button></div>
<small id="help">画面可以直接点，向上滑动查看更多。</small>
</footer>
<script>
(()=>{'use strict';
const $=id=>document.getElementById(id), screen=$('screen'), status=$('status'),config=__REMOTE_CONFIG__;
let token=location.hash.slice(1),client=sessionStorage.getItem('dot-client')||crypto.randomUUID();
if(token){sessionStorage.setItem('dot-token',token);history.replaceState(null,'',location.pathname)}else token=sessionStorage.getItem('dot-token')||'';
sessionStorage.setItem('dot-client',client);
let frameId='',lease='',seq=1,pollMs=config.pollMs,timer,frame,busy=false,loading=false,stopped=false,drag=false,picking=false,press,revision=0,lastFrameAt=0;
const say=text=>status.textContent=text;
let ready=false,closing=false,idle=0;
function controls(){
  const enabled=ready&&lease&&!stopped&&!closing;
  document.body.dataset.live=String(Boolean(enabled));
  document.querySelectorAll('footer button,#tabs,#file,#dialog button,#choices button,#preview').forEach(button=>button.disabled=busy||!enabled);
  $('end').disabled=closing;
}
const headers=()=>({Authorization:'Bearer '+token,'X-Remote-Client':client,'X-Remote-Lease':lease,'X-Remote-Frame':frameId});
async function api(path,body,extra){const abort=new AbortController(),timeout=setTimeout(()=>abort.abort(),path==='upload'?config.uploadTimeoutMs:config.requestTimeoutMs);try{const response=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',headers:{...headers(),...(extra||{'Content-Type':'application/json'})},body:body===undefined?undefined:extra?body:JSON.stringify(body),signal:abort.signal});let value;try{value=await response.json()}catch{throw new Error('连接中断，正在自动重试…')}if(!response.ok){const error=new Error(value.error);error.status=response.status;throw error}return value}finally{clearTimeout(timeout)}}
function pause(message){
  ++revision;ready=false;lease='';frame=undefined;frameId='';press=undefined;clearTimeout(timer);
  screen.hidden=true;screen.removeAttribute('src');
  for(const id of ['tabs','tools','dialog','hint','task','view'])$(id).hidden=true;
  $('choices').replaceChildren();delete $('choices').dataset.value;delete $('guide').dataset.task;
  $('preview').setAttribute('aria-expanded','false');$('preview').textContent='查看电脑画面';
  $('resume').hidden=stopped||closing;
  if(stopped){$('end').hidden=true;$('text').value='';$('prompt').value='';sessionStorage.removeItem('dot-token')}
  controls();say(message);
}
function failed(error){
  ready=false;controls();
  if(error.status===410||error.status===401){stopped=true;pause(error.message)}
  else if(error.status===409)pause(error.message);
  else if(!lease||Date.now()-lastFrameAt>=config.leaseMs)pause('连接已中断，请点「继续操作」。');
  else say('连接中断，正在自动重试…');
}
function schedule(){
  clearTimeout(timer);
  if(!lease||stopped||closing||document.hidden)return;
  const wait=Math.min(config.idlePollMs, config.leaseMs/3, pollMs*2**Math.min(idle,4));
  timer=setTimeout(refresh,wait);
}
async function connect(){
  if(loading||stopped||closing)return;
  const rev=++revision;
  loading=true;$('resume').hidden=true;say('正在连接…');
  try{
    const value=await api('connect',{});
    if(stopped||closing||revision!==rev)return;
    lease=value.lease;seq=value.nextSeq;pollMs=value.pollMs;lastFrameAt=Date.now();idle=0;
    if(document.hidden){release();return}
    await refresh();
  }catch(error){if(rev===revision)failed(error)}
  finally{loading=false}
}
function entry(show){
  $('entry').hidden=!show;
  $('type').textContent=show?'收起输入':'输入文字';
  $('type').setAttribute('aria-expanded',String(show));help();
}
$('type').onclick=()=>{entry($('entry').hidden);if(!$('entry').hidden)$('text').focus()};
function paint(value){
  const tabs=$('tabs'),selected=String(value.tabId),signature=JSON.stringify(value.tabs);
  if(tabs.dataset.value!==signature){
    tabs.replaceChildren(...value.tabs.map(tab=>{
      const option=document.createElement('option');option.value=tab.id;option.textContent=tab.title;return option;
    }));
    tabs.dataset.value=signature;
  }
  tabs.value=selected;tabs.hidden=value.tabs.length<2;
  $('task').hidden=Boolean(value.dialog);
  const choices=$('choices'), buttons=value.task?.controls||[], direct=buttons.length>0&&buttons.length<=6&&!value.fileChooser;
  $('task-title').textContent=value.fileChooser?'选择要上传的文件':value.task?.title||(direct?'选择一项':'点画面继续操作');
  const signatureButtons=JSON.stringify(direct?buttons:[]);
  const taskId=$('task-title').textContent+signatureButtons;
  if($('guide').dataset.task!==taskId){
    $('guide').textContent=value.fileChooser?'选好后会传到电脑上的当前页面。':direct?'直接点选，完成后点右上角「结束操作」。':'直接点画面里的按钮。看不清时可以放大。';
    $('guide').dataset.task=taskId;
  }
  choices.hidden=!direct;
  if(choices.dataset.value!==signatureButtons){
    choices.replaceChildren(...(direct?buttons:[]).map(control=>{
      const button=document.createElement('button');
      button.textContent=control.label;
      button.onclick=async()=>{
        if(await action({kind:'control',key:control.key})&&ready&&!frame?.dialog&&$('guide').dataset.task===taskId){
          $('guide').textContent='已点选「'+control.label+'」。';
        }
      };
      return button;
    }));
    choices.dataset.value=signatureButtons;
  }
  $('preview').hidden=!direct;
  const showOriginal=!direct||$('preview').getAttribute('aria-expanded')==='true';
  $('view').hidden=Boolean(value.dialog)||!showOriginal;
  if(value.task?.editing&&!frame?.task?.editing)entry(true);
  $('tools').hidden=Boolean(value.dialog)||!showOriginal;$('upload').hidden=!value.fileChooser;
  $('dialog').hidden=!value.dialog;
  if(value.dialog){
    $('dialogText').textContent=value.dialog.message;
    $('prompt').hidden=value.dialog.type!=='prompt';
    if($('prompt').dataset.message!==value.dialog.message){
      $('prompt').value=value.dialog.defaultPrompt||'';$('prompt').dataset.message=value.dialog.message;
    }
  }else{delete $('prompt').dataset.message;$('prompt').value=''}
  $('hint').hidden=true;screen.hidden=false;
}
async function refresh(){
  if(!lease||stopped||closing||document.hidden)return;
  const current=lease,rev=++revision;
  clearTimeout(timer);
  try{
    const value=await api('frame');
    if(current!==lease||rev!==revision||closing||stopped)return;
    idle=value.image||busy||!ready||value.dialog||value.fileChooser?0:idle+1;
    if(value.image){screen.src='data:image/jpeg;base64,'+value.image;frameId=value.frameId||'';delete value.image}
    paint(value);frame=value;
    lastFrameAt=Date.now();ready=true;controls();
    if(!busy)say('已连接');
    return true;
  }catch(error){if(current===lease&&rev===revision){idle=0;failed(error)}}
  finally{if(rev===revision)schedule()}
}
async function action(input,file){
  if(!lease||busy||!ready||stopped||closing||!frame)return false;
  busy=true;controls();++revision;clearTimeout(timer);
  const current=lease;let success=false;
  say(file?'正在上传…':'正在操作…');
  try{
    if(file)await api('upload',file,{'X-Remote-Sequence':String(seq++),'X-Remote-Filename':encodeURIComponent(file.name)});
    else await api('input',{seq:seq++,input:{tabId:frame.tabId,...input}});
    success=true;
  }catch(error){
    if(current===lease&&!closing&&!stopped){
      if(error.status===410||error.status===401)failed(error);
      else pause(error.status?error.message:'操作结果未确认，恢复后请先看画面。');
    }
  }finally{
    const refreshed=current===lease&&await refresh();
    busy=false;controls();
    if(refreshed&&current===lease&&!stopped)say('已连接');
  }
  return success;
}
$('preview').onclick=()=>{
  const open=$('preview').getAttribute('aria-expanded')!=='true';
  $('preview').setAttribute('aria-expanded',String(open));
  $('preview').textContent=open?'收起电脑画面':'查看电脑画面';
  $('view').hidden=$('tools').hidden=!open;
};
$('zoom').onclick=()=>{
  const zoom=$('view').classList.toggle('zoom');
  $('zoom').textContent=zoom?'还原画面':'放大画面';$('zoom').setAttribute('aria-pressed',String(zoom));help();
};
$('more').onclick=()=>{
  $('keys').hidden=!$('keys').hidden;$('more').setAttribute('aria-expanded',String(!$('keys').hidden));
  $('more').textContent=$('keys').hidden?'更多操作':'收起操作';
  if($('keys').hidden&&drag)$('drag').click();
};
function help(){
  $('help').textContent=drag?'按住画面中的目标移动。点「拖动」关闭。':!$('entry').hidden?'先点画面里的输入框，再在这里写字并点「填入」。':$('view').classList.contains('zoom')?'左右滑动平移，上下滑动翻页。':'画面可以直接点，向上滑动查看更多。';
}
function point(event){const box=screen.getBoundingClientRect();return{x:Math.max(0,Math.min(1,(event.clientX-box.left)/box.width)),y:Math.max(0,Math.min(1,(event.clientY-box.top)/box.height))}}
screen.addEventListener('pointerdown',event=>{if(!event.isPrimary){press=undefined;return}if(!ready||busy||!lease||frame?.dialog)return;press={...point(event),clientX:event.clientX,clientY:event.clientY};screen.setPointerCapture(event.pointerId);event.preventDefault()});
screen.addEventListener('pointerup',event=>{if(!press||!frame||!ready)return;const start=press,end=point(event);press=undefined;const distance=Math.hypot(event.clientX-start.clientX,event.clientY-start.clientY);if(distance<8)void action({kind:'click',x:start.x,y:start.y});else if(drag)void action({kind:'drag',x:start.x,y:start.y,toX:end.x,toY:end.y});else void action({kind:'scroll',x:start.x,y:start.y,deltaX:Math.max(-4000,Math.min(4000,(start.x-end.x)*frame.width)),deltaY:Math.max(-4000,Math.min(4000,(start.y-end.y)*frame.height))})});
screen.addEventListener('pointercancel',()=>{press=undefined});screen.addEventListener('wheel',event=>{event.preventDefault();void action({kind:'scroll',...point(event),deltaX:Math.max(-4000,Math.min(4000,event.deltaX)),deltaY:Math.max(-4000,Math.min(4000,event.deltaY))})},{passive:false});
$('drag').onclick=()=>{drag=!drag;$('view').classList.toggle('drag',drag);help();$('drag').setAttribute('aria-pressed',String(drag))};$('back').onclick=()=>action({kind:'back'});
document.querySelectorAll('[data-key]').forEach(button=>button.onclick=()=>action({kind:'key',key:button.dataset.key}));
$('tabs').onchange=()=>action({kind:'select-tab',tabId:Number($('tabs').value)});
$('send').onclick=async()=>{const text=$('text').value;if(text&&!busy&&await action({kind:'text',text})&&$('text').value===text)$('text').value=''};
$('file').onclick=()=>{picking=true};$('file').oncancel=()=>{picking=false;void refresh()};
$('file').onchange=async()=>{picking=false;const file=$('file').files[0];if(file)await action(null,file);$('file').value=''};
$('dialogYes').onclick=()=>action({kind:'dialog',accept:true,text:$('prompt').value});$('dialogNo').onclick=()=>action({kind:'dialog',accept:false});
function release(){if(!lease)return;void fetch('/api/release',{method:'POST',headers:headers(),body:'{}',keepalive:true}).catch(()=>{});pause('操作已暂停，点击“继续操作”即可连接。')}
document.addEventListener('visibilitychange',()=>{if(document.hidden&&!picking)release();else if(!document.hidden&&lease&&!busy&&!picking)void refresh()});window.addEventListener('pagehide',release);
$('resume').onclick=connect;
$('end').onclick=async()=>{
  if(closing||stopped)return;
  closing=true;++revision;controls();clearTimeout(timer);
  try{await api('close',{})}
  catch(error){
    if(error.status!==410&&error.status!==401){
      closing=false;pause(error.status?error.message:'暂时无法确认结束，恢复网络后再点「结束」。');return;
    }
  }
  stopped=true;pause('操作已结束，可以返回微信聊天。');
};
controls();if(token)void connect();else{stopped=true;pause('请从微信里的完整链接打开操作页。')}
})();
</script></body></html>`;
