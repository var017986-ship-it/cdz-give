// Development-only Chrome fixture. Never included in the extension archive.
(() => {
  const calls = []; const listeners = []; const prefs = { dark:false, settings:{mode:'normal'} };
  let config = { mode:'byok',provider:'deepseek',model:'deepseek-flash',verifyModel:'',verifyBeforeFill:false,autoSubmit:false,maxTasks:25,allowSharing:false,hasKey:false };
  const examples = [
    { taskNum:1, payload:{ answer:{ id:'preview-1',local:true,status:'pending',question:'Найдите корни уравнения $x^2-5x+6=0$.',answer:'2; 3',explanation:'Разложим на множители: $(x-2)(x-3)=0$. Получаем $x=2$ или $x=3$.',options:[],subject:'Математика' } } },
    { taskNum:2, payload:{ answer:{ id:'preview-2',local:true,status:'pending',question:'Решите уравнение $3x+6=15$.',answer:'3',explanation:'Вычтем 6 из обеих частей, затем разделим на 3: $x=3$.',options:[],subject:'Математика' } } }
  ];
  function reply(message) {
    calls.push({type:message.type,config:message.config ? {...message.config,apiKey:undefined}:undefined,prefs:message.prefs});
    if(message.type==='AI_GET_CONFIG') return {ok:true,config:{...config}};
    if(message.type==='AI_SAVE_CONFIG') { config={...config,...message.config,hasKey:message.config.clearKey ? false : !!message.config.apiKey || config.hasKey}; delete config.apiKey; return {ok:true}; }
    if(message.type==='AI_TEST') return {ok:false,error:'Это предпросмотр. Запрос к провайдеру не отправлялся.'};
    if(message.type==='STORAGE_GET_UI_PREFS') return {ok:true,prefs};
    if(message.type==='STORAGE_SET_UI_PREFS') {Object.assign(prefs,message.prefs);return {ok:true};}
    if(message.type==='STORAGE_LOAD_TEST') return {ok:true,entry:{items:examples},allTestsSummary:[]};
    if(message.type==='TG_GET_STATE') return {ok:true,paired:false,pending:false};
    if(message.type==='API_META') return {ok:true,data:{daily_limit:10,remaining_limit:10}};
    if(message.type==='REPORT_GET') return {ok:true,report:{title:'Разбор работы',createdAt:Date.now(),droppedImages:0,items:examples.map(item=>({...item.payload.answer,taskNum:item.taskNum,selected:[],confirmed:false,image:''}))}};
    if(message.type==='CAPTURE_TAB'||message.type==='API_SOLVE'||message.type==='API_RETRY'||message.type==='REPORT_CREATE') return {ok:false,error:'Это предпросмотр интерфейса. Запросы к ИИ отключены.'};
    return {ok:true};
  }
  window.cdzPreviewCalls = calls;
  window.chrome = {
    runtime:{getURL:path=>location.origin+'/'+path,sendMessage(message,callback){const response=reply(message);if(callback)queueMicrotask(()=>callback(response));return Promise.resolve(response);},onMessage:{addListener:fn=>listeners.push(fn)},openOptionsPage:async()=>{calls.push({type:'OPEN_OPTIONS'});}},
    storage:{local:{get(keys,callback){const data={cdz_ui_prefs_v3:prefs};if(callback)callback(data);return Promise.resolve(data);}}},
    tabs:{query:async()=>[{id:1,url:'https://school.mos.ru/preview'}],sendMessage:async(id,message)=>{calls.push(message);return {ok:true};}},
    scripting:{executeScript:async()=>[]}
  };
})();
