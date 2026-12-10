// No frontend framework or account data is shipped to the phone.
export const remotePage = String.raw`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>dot 操作页</title><style>
*{box-sizing:border-box}body{margin:0;background:#f6f5f1;color:#252823;font:15px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}header,footer,aside{padding:12px 14px}header{display:flex;align-items:center;gap:10px}header strong{font-size:18px;flex:1}button,select,textarea{font:inherit;color:inherit;border:1px solid #c5c8be;border-radius:8px;background:#fff;padding:9px 12px}button{cursor:pointer}button:disabled{opacity:.45}button.primary{background:#276851;color:#fff;border-color:#276851}#status{padding:0 14px 10px;color:#61695b;font-size:13px;min-height:28px}#screen{display:block;max-width:100%;height:auto;margin:auto;touch-action:pinch-zoom;user-select:none;background:#e8e9e2}main{min-height:180px;background:#e8e9e2;overflow:auto}footer{display:grid;gap:10px}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}textarea{width:100%;min-height:72px;resize:vertical}#send{margin-left:auto}#tabs{max-width:55vw}aside{background:#fff8db}#dialogText{white-space:pre-wrap;margin:0 0 10px}#prompt{width:100%;margin-bottom:8px}small{font-size:12px;color:#6b7166}#resume{margin-left:14px;margin-bottom:10px}[hidden]{display:none!important}#hint{padding:45px 15px;text-align:center;color:#70766b}button[aria-pressed=true]{background:#e3eee6;border-color:#276851}#file{max-width:100%}
</style>
<header><strong>dot</strong><select id="tabs" aria-label="标签页" hidden></select><button id="end">结束</button></header>
<div id="status" role="status">正在连接…</div><button id="resume" class="primary" hidden>继续操作</button>
<main><div id="hint">电脑保持在线，就能在这里操作。</div><img id="screen" alt="dot 当前画面" draggable="false" hidden></main>
<aside id="dialog" hidden><p id="dialogText"></p><textarea id="prompt" aria-label="弹窗输入" hidden></textarea><div class="row"><button id="dialogNo">取消</button><button id="dialogYes" class="primary">确定</button></div></aside>
<footer><div class="row"><button id="back">返回</button><button data-key="Escape">Esc</button><button data-key="Tab">Tab</button><button data-key="Backspace">删除</button><button data-key="Enter">回车</button><button id="drag" aria-pressed="false">拖动</button></div>
<textarea id="text" aria-label="输入文字" placeholder="先点画面中的输入框，再在这里写字"></textarea><div class="row"><small>双指放大，滑动滚动；拖动前点“拖动”。</small><button id="send" class="primary">输入文字</button></div>
<div id="upload" hidden><label>选择文件 <input id="file" type="file"></label></div></footer>
<script>
(()=>{'use strict';
const $=id=>document.getElementById(id), screen=$('screen'), status=$('status'),config=__REMOTE_CONFIG__;
let token=location.hash.slice(1),client=sessionStorage.getItem('dot-client')||crypto.randomUUID();
if(token){sessionStorage.setItem('dot-token',token);history.replaceState(null,'',location.pathname)}else token=sessionStorage.getItem('dot-token')||'';
sessionStorage.setItem('dot-client',client);
let frameId='',lease='',seq=1,pollMs=config.pollMs,timer,frame,busy=false,loading=false,stopped=false,drag=false,picking=false,press,revision=0,lastFrameAt=0;
const say=text=>status.textContent=text;
const controls=()=>document.querySelectorAll('footer button,#tabs,#file,#dialog button').forEach(button=>button.disabled=busy||!lease||stopped);
const headers=()=>({Authorization:'Bearer '+token,'X-Remote-Client':client,'X-Remote-Lease':lease,'X-Remote-Frame':frameId});
async function api(path,body,extra){const abort=new AbortController(),timeout=setTimeout(()=>abort.abort(),path==='upload'?config.uploadTimeoutMs:config.requestTimeoutMs);try{const response=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',headers:{...headers(),...(extra||{'Content-Type':'application/json'})},body:body===undefined?undefined:extra?body:JSON.stringify(body),signal:abort.signal});let value;try{value=await response.json()}catch{throw new Error('连接中断，正在自动重试…')}if(!response.ok){const error=new Error(value.error);error.status=response.status;throw error}return value}finally{clearTimeout(timeout)}}
function pause(message){lease='';clearTimeout(timer);controls();$('resume').hidden=stopped;say(message)}
function failed(error){if(error.status===410||error.status===401){stopped=true;pause(error.message)}else if(error.status===409){pause(error.message)}else say(error.message||'连接中断，正在自动重试…')}
function schedule(){clearTimeout(timer);if(lease&&!stopped&&!document.hidden)timer=setTimeout(refresh,pollMs)}
async function connect(){if(loading||stopped)return;loading=true;$('resume').hidden=true;say('正在连接…');try{const value=await api('connect',{});lease=value.lease;controls();seq=value.nextSeq;pollMs=value.pollMs;lastFrameAt=Date.now();await refresh()}catch(error){failed(error);if(!stopped)$('resume').hidden=false}finally{loading=false}}
async function refresh(){if(!lease||stopped||document.hidden)return;const current=lease,rev=revision;try{const value=await api('frame');if(current!==lease||rev!==revision)return;lastFrameAt=Date.now();frame=value;if(value.image){screen.src='data:image/jpeg;base64,'+value.image;frameId=value.frameId||'';}screen.hidden=false;$('hint').hidden=true;
const tabs=$('tabs'),selected=String(value.tabId),signature=JSON.stringify(value.tabs);if(tabs.dataset.value!==signature){tabs.replaceChildren(...value.tabs.map(tab=>{const option=document.createElement('option');option.value=tab.id;option.textContent=tab.title;return option}));tabs.dataset.value=signature}tabs.value=selected;tabs.hidden=value.tabs.length<2;
$('upload').hidden=!value.fileChooser;$('dialog').hidden=!value.dialog;if(value.dialog){$('dialogText').textContent=value.dialog.message;$('prompt').hidden=value.dialog.type!=='prompt';if($('prompt').dataset.message!==value.dialog.message){$('prompt').value=value.dialog.defaultPrompt||'';$('prompt').dataset.message=value.dialog.message}}
if(!busy)say('已连接 · 直接点画面操作');return true;
}catch(error){failed(error);if(lease&&Date.now()-lastFrameAt>config.leaseMs)pause('连接已中断。点击继续操作，或回微信发送“打开操作页”获取新链接。')}finally{schedule()}}
async function action(input,file){if(!lease||busy||stopped||!frame)return false;busy=true;controls();++revision;clearTimeout(timer);const current=lease;let success=false;say('正在操作…');try{if(file){await api('upload',file,{'X-Remote-Sequence':String(seq++),'X-Remote-Filename':encodeURIComponent(file.name)})}else await api('input',{seq:seq++,input:{tabId:frame.tabId,...input}});success=true;if(current===lease)say('操作完成')}catch(error){failed(error);if(!stopped)pause(error.status?error.message:'连接中断，操作结果未确认。继续连接后先看画面。')}finally{let refreshed=false;try{if(current===lease)refreshed=await refresh()}finally{busy=false;controls();if(refreshed&&current===lease&&!stopped)say('已连接 · 直接点画面操作')}}return success}
function point(event){const box=screen.getBoundingClientRect();return{x:Math.max(0,Math.min(1,(event.clientX-box.left)/box.width)),y:Math.max(0,Math.min(1,(event.clientY-box.top)/box.height))}}
screen.addEventListener('pointerdown',event=>{if(busy||!lease)return;press={...point(event),clientX:event.clientX,clientY:event.clientY};screen.setPointerCapture(event.pointerId);event.preventDefault()});
screen.addEventListener('pointerup',event=>{if(!press)return;const start=press,end=point(event);press=undefined;const distance=Math.hypot(event.clientX-start.clientX,event.clientY-start.clientY);if(distance<8)void action({kind:'click',x:start.x,y:start.y});else if(drag)void action({kind:'drag',x:start.x,y:start.y,toX:end.x,toY:end.y});else void action({kind:'scroll',x:start.x,y:start.y,deltaX:Math.max(-4000,Math.min(4000,(start.x-end.x)*frame.width)),deltaY:Math.max(-4000,Math.min(4000,(start.y-end.y)*frame.height))})});
screen.addEventListener('pointercancel',()=>{press=undefined});screen.addEventListener('wheel',event=>{event.preventDefault();void action({kind:'scroll',...point(event),deltaX:Math.max(-4000,Math.min(4000,event.deltaX)),deltaY:Math.max(-4000,Math.min(4000,event.deltaY))})},{passive:false});
$('drag').onclick=()=>{drag=!drag;$('drag').setAttribute('aria-pressed',String(drag))};$('back').onclick=()=>action({kind:'back'});
document.querySelectorAll('[data-key]').forEach(button=>button.onclick=()=>action({kind:'key',key:button.dataset.key}));
$('tabs').onchange=()=>action({kind:'select-tab',tabId:Number($('tabs').value)});
$('send').onclick=async()=>{const text=$('text').value;if(text&&!busy&&await action({kind:'text',text})&&$('text').value===text)$('text').value=''};
$('file').onclick=()=>{picking=true};$('file').oncancel=()=>{picking=false;void refresh()};
$('file').onchange=async()=>{picking=false;const file=$('file').files[0];if(file)await action(null,file);$('file').value=''};
$('dialogYes').onclick=()=>action({kind:'dialog',accept:true,text:$('prompt').value});$('dialogNo').onclick=()=>action({kind:'dialog',accept:false});
function release(){if(!lease)return;void fetch('/api/release',{method:'POST',headers:headers(),body:'{}',keepalive:true}).catch(()=>{});pause('操作已暂停，点击“继续操作”即可连接。')}
document.addEventListener('visibilitychange',()=>{if(document.hidden&&!picking)release();else if(!document.hidden&&lease&&!busy)void refresh()});window.addEventListener('pagehide',release);
$('resume').onclick=connect;$('end').onclick=async()=>{try{await api('close',{})}catch(error){if(error.status!==410&&error.status!==401){pause(error.status?error.message:'暂时无法确认结束，请恢复网络后再点“结束”。');return}}stopped=true;pause('操作已结束，可以返回微信聊天。');screen.hidden=true;sessionStorage.removeItem('dot-token')};
controls();if(token)void connect();else{stopped=true;pause('请从微信里的完整链接打开操作页。')}
})();
</script></html>`;
