/* Raff multi-device connection. Uses only the Supabase publishable/anon key;
   database security is enforced by the RLS policies in the migrations. */
(() => {
  'use strict';
  const CONFIG_KEY = 'raff-cloud-config-v1';
  const STATUS_ID = 'raffCloudStatus';
  const AUTH_REDIRECT_URL = window.location.origin + window.location.pathname;
  const APP_TABLE = 'shop_records';
  const arrays = [
    ['product', 'raff-products'], ['customer', 'raff-customers'],
    ['supplier', 'raff-suppliers'], ['order', 'raff-orders'],
    ['quote', 'raff-quotes'], ['business_doc', 'raff-docs'],
    ['production_recipe', 'raff-production-recipes']
  ];
  let client = null, session = null, shop = null, member = null;
  let baseline = new Map(), syncing = false, pending = false, debounce = 0;
  let realtime = null, initializing = false;
  let auditRows = [], auditNames = new Map(), auditOffset = 0, auditHasMore = false, auditBusy = false;

  const parse = (key, fallback) => {
    try { const value = JSON.parse(localStorage.getItem(key)); return value ?? fallback; }
    catch { return fallback; }
  };
  const uuid = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const keyPart = value => encodeURIComponent(String(value || '').normalize('NFKC').trim().toLocaleLowerCase('ar'));
  function stableId(type,item) {
    if (item._raffId) return String(item._raffId);
    if (type==='product') return item.sku ? 'sku-'+keyPart(item.sku) : 'name-'+keyPart(item.name);
    if (type==='customer') return item.phone ? 'phone-'+keyPart(item.phone) : 'name-'+keyPart(item.name);
    if (type==='supplier') return 'name-'+keyPart(item.name);
    if (type==='order') return 'order-'+keyPart(item.invoiceNo || item.id || uuid());
    if (type==='quote') return 'quote-'+keyPart(item.invoiceNo || item.id || uuid());
    if (type==='business_doc') return 'doc-'+keyPart(item.docNo || item.id || uuid());
    return 'record-'+keyPart(item.id || item.name || uuid());
  }
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function ensureUi() {
    if (!document.getElementById('raffCloudPanel')) {
      const style = document.createElement('style');
      style.textContent = '#raffCloudStatus{border:1px solid #e8ece8;background:#fff;border-radius:11px;padding:9px 12px;color:#176b4b;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}.raff-cloud-overlay{position:fixed;inset:0;background:#13251dcc;z-index:40;display:none;align-items:center;justify-content:center;padding:15px}.raff-cloud-overlay.open{display:flex}.raff-cloud-card{background:#fff;width:min(540px,100%);max-height:90dvh;overflow:auto;padding:21px;border-radius:17px;box-shadow:0 24px 80px #10201640}.raff-cloud-card h2{margin:0;font-size:19px}.raff-cloud-card .hint{font-size:12px;color:#718077;line-height:1.8}.raff-cloud-card input,.raff-cloud-card select{display:block;width:100%;margin-top:5px;padding:10px;border:1px solid #e0e7e1;border-radius:9px;background:#fff}.raff-cloud-card label{display:block;margin:10px 0;color:#58665d;font-size:12px}.raff-cloud-actions{display:flex;gap:8px;margin-top:12px}.raff-cloud-actions>*{flex:1}.raff-cloud-error{color:#a13d34;font-size:12px;line-height:1.7}.raff-cloud-ok{color:#176b4b;font-size:12px;line-height:1.7}';
      document.head.appendChild(style);
      const button = document.createElement('button');
      button.id = STATUS_ID; button.type = 'button'; button.textContent = '☁ ربط الأجهزة';
      button.title = 'حسابات المحل والمزامنة'; button.onclick = openPanel;
      document.querySelector('.top-actions')?.prepend(button);
      const overlay = document.createElement('div'); overlay.id = 'raffCloudPanel'; overlay.className = 'raff-cloud-overlay';
      overlay.onclick = event => { if (event.target === overlay) closePanel(); };
      document.body.appendChild(overlay);
      document.addEventListener('visibilitychange',()=>{
        if(document.visibilityState==='visible'&&client&&session&&shop&&!pending&&!syncing){
          loadRemote({initial:false}).catch(err=>console.error('Raff sync refresh:',err));
        }
      });
    }
  }

  function setStatus(text, tone = '') {
    const button = document.getElementById(STATUS_ID);
    if (button) { button.textContent = text; button.dataset.tone = tone; }
  }

  function panelShell(content) {
    const overlay = document.getElementById('raffCloudPanel');
    overlay.innerHTML = `<section class="raff-cloud-card" dir="rtl"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><h2>ربط أجهزة المحل</h2><button class="close" onclick="window.RaffCloud.closePanel()" aria-label="إغلاق">×</button></div>${content}</section>`;
    overlay.classList.add('open');
  }
  function closePanel() { document.getElementById('raffCloudPanel')?.classList.remove('open'); }

  function openPanel() {
    const cfg = parse(CONFIG_KEY, {});
    if (!client) {
      panelShell(`<p class="hint">للمزامنة بين الأجهزة، اربط المشروع بقاعدة سحابية Supabase. خذ رابط المشروع ومفتاحه العام (publishable أو anon) من إعدادات Supabase API؛ لا تستخدم Service Role Key هنا.</p>
        <label>رابط مشروع Supabase<input id="raffCloudUrl" type="url" dir="ltr" placeholder="https://your-project.supabase.co" value="${esc(cfg.url || '')}"></label>
        <label>المفتاح العام للمشروع<input id="raffCloudKey" type="password" dir="ltr" autocomplete="off" placeholder="sb_publishable_… أو anon key"></label>
        <button class="primary" onclick="window.RaffCloud.connect()">حفظ الاتصال</button>
        <div id="raffCloudMessage" class="hint"></div>`);
      return;
    }
    if (!session) {
      panelShell(`<p class="hint">أنشئ حسابًا مستقلًا لكل مستخدم. بعد تسجيل المحاسب، يضيفه مالك المحل من بريده الإلكتروني.</p>
        <label>البريد الإلكتروني<input id="raffAuthEmail" type="email" autocomplete="username" dir="ltr"></label>
        <label>كلمة المرور<input id="raffAuthPassword" type="password" autocomplete="current-password" dir="ltr" minlength="8"></label>
        <div class="raff-cloud-actions"><button class="primary" onclick="window.RaffCloud.signIn()">تسجيل الدخول</button><button class="select" onclick="window.RaffCloud.signUp()">إنشاء حساب</button></div>
        <button class="select" style="margin-top:9px;width:100%" onclick="window.RaffCloud.resendConfirmation()">إعادة إرسال رسالة تأكيد البريد</button>
        <div id="raffCloudMessage" class="hint"></div><button class="select" style="margin-top:10px;width:100%" onclick="window.RaffCloud.resetConnection()">تغيير إعداد الاتصال</button>`);
      return;
    }
    if (!shop) {
      const localProfile = parse('raff-profile', {});
      panelShell(`<p class="hint">الحساب: <b dir="ltr">${esc(session.user.email)}</b>. إذا كنت مالك محل جديدًا، أنشئ المحل من هذا الجهاز. إذا كنت موظفًا، لا تنشئ محلًا جديدًا؛ اطلب من المالك إضافتك ثم اضغط «تحديث العضوية».</p>
        <label>اسم المحل<input id="raffShopName" value="${esc(localProfile.shop || '')}" placeholder="اسم المحل"></label>
        <div class="raff-cloud-actions"><button class="primary" onclick="window.RaffCloud.createShop()">إنشاء المحل ومزامنة بيانات هذا الجهاز</button><button class="select" onclick="window.RaffCloud.refreshMembership()">تحديث العضوية</button></div>
        <div id="raffCloudMessage" class="hint"></div><button class="select" style="margin-top:10px;width:100%" onclick="window.RaffCloud.signOut()">تسجيل الخروج</button>`);
      return;
    }
    panelShell(`<p class="hint">المحل: <b>${esc(shop.name)}</b><br>الحساب: <b dir="ltr">${esc(session.user.email)}</b> · الدور: <b>${roleLabel(member.role)}</b></p>
      <div class="raff-cloud-actions"><button class="primary" onclick="window.RaffCloud.syncNow()">مزامنة الآن</button><button class="select" onclick="window.RaffCloud.refreshMembership()">تحديث العضوية</button></div>
      ${['owner','accountant'].includes(member.role) ? `<button class="select" style="width:100%;margin-top:9px" onclick="window.RaffCloud.showAudit()">سجل نشاط المحل</button><div id="raffAuditContainer"></div>` : ''}
      ${member.role === 'owner' ? `<hr style="border:0;border-top:1px solid #e8ece8;margin:16px 0"><b>إضافة محاسب أو موظف</b><p class="hint">يجب أن ينشئ الموظف حسابه في رفّ أولًا، ثم أدخل بريده المسجل.</p>
      <label>اسم الموظف<input id="raffMemberName" placeholder="الاسم الظاهر"></label><label>بريد حسابه<input id="raffMemberEmail" type="email" dir="ltr" placeholder="name@example.com"></label>
      <label>نوع الحساب<select id="raffMemberRole"><option value="accountant">محاسب</option><option value="cashier">كاشير</option><option value="sales_rep">مندوب</option></select></label>
      <button class="primary" onclick="window.RaffCloud.addMember()">إضافة للحساب</button><div id="raffMembersList"></div>` : ''}
      <div id="raffCloudMessage" class="hint"></div><button class="select" style="margin-top:10px;width:100%" onclick="window.RaffCloud.signOut()">تسجيل الخروج من هذا الجهاز</button>
      <p class="hint">حالة البيانات: ${pending ? 'توجد تغييرات بانتظار المزامنة' : 'متزامنة'}.</p>`);
    if (member.role === 'owner') listMembers();
  }

  function roleLabel(role) { return ({owner:'مالك المحل',accountant:'محاسب',cashier:'كاشير',sales_rep:'مندوب'})[role] || role; }
  function message(text, error = false) {
    const el = document.getElementById('raffCloudMessage');
    if (el) { el.textContent = text; el.className = error ? 'raff-cloud-error' : 'raff-cloud-ok'; }
  }
  function saveConfig(url, key) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({url: url.replace(/\/$/, ''), key}));
  }
  function isServiceRoleKey(key) {
    if(/^sb_secret_/i.test(key))return true;
    try { const part=key.split('.')[1]; if(!part)return false; const payload=JSON.parse(atob(part.replace(/-/g,'+').replace(/_/g,'/'))); return payload.role==='service_role'; }
    catch { return false; }
  }
  function loadSdk() {
    if (window.supabase?.createClient) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
      script.onload = resolve; script.onerror = () => reject(new Error('تعذر تحميل مكتبة الاتصال؛ تحقق من الإنترنت.'));
      document.head.appendChild(script);
    });
  }
  async function connect() {
    const url = document.getElementById('raffCloudUrl')?.value.trim();
    const key = document.getElementById('raffCloudKey')?.value.trim() || parse(CONFIG_KEY, {}).key;
    if (!url || !key || !/^https:\/\//i.test(url)) return message('أدخل رابط HTTPS ومفتاحًا عامًا صحيحًا.', true);
    if(isServiceRoleKey(key))return message('هذا مفتاح Service Role سري. لا تستخدمه في المتصفح. أدخل المفتاح العام publishable أو anon من إعدادات Supabase.',true);
    try {
      message('جارٍ حفظ إعداد الربط…'); await loadSdk();
      saveConfig(url, key); client = window.supabase.createClient(url, key, {auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
      const {data, error} = await client.auth.getSession(); if (error) throw error;
      session = data.session; setStatus(session ? '☁ جارٍ الربط' : '☁ تسجيل الدخول');
      if (session) await activateSession(); else { message('حُفظ إعداد الاتصال على هذا الجهاز. سجّل الدخول أو أنشئ حسابًا.'); openPanel(); }
    } catch (err) { message(err.message || 'تعذر الاتصال. راجع رابط المشروع والمفتاح.', true); }
  }
  async function ensureClient() {
    if (client) return client;
    const cfg = parse(CONFIG_KEY, {}); if (!cfg.url || !cfg.key) throw new Error('أدخل إعداد الاتصال أولًا.');
    await loadSdk();
    client = window.supabase.createClient(cfg.url, cfg.key, {auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
    const {data, error} = await client.auth.getSession(); if (error) throw error; session = data.session;
    return client;
  }
  async function signIn() {
    try {
      const c = await ensureClient();
      const {data, error} = await c.auth.signInWithPassword({email:document.getElementById('raffAuthEmail').value.trim(),password:document.getElementById('raffAuthPassword').value});
      if (error) throw error; session = data.session; await activateSession();
    } catch (err) { message(err.message || 'تعذر تسجيل الدخول.', true); }
  }
  async function signUp() {
    try {
      const email = document.getElementById('raffAuthEmail').value.trim(), password = document.getElementById('raffAuthPassword').value;
      if (password.length < 8) throw new Error('كلمة المرور يجب ألا تقل عن ٨ أحرف.');
      const c = await ensureClient();
      const {data, error} = await c.auth.signUp({email,password,options:{emailRedirectTo:AUTH_REDIRECT_URL}}); if (error) throw error;
      if (!data.session) { message('تم إنشاء الحساب. أكّد بريدك الإلكتروني ثم ارجع وسجّل الدخول.'); return; }
      session = data.session; await activateSession();
    } catch (err) { message(err.message || 'تعذر إنشاء الحساب.', true); }
  }
  async function resendConfirmation() {
    try {
      const email=document.getElementById('raffAuthEmail')?.value.trim();
      if(!email||!email.includes('@'))throw new Error('اكتب البريد الذي سجلت به أولًا.');
      const c=await ensureClient();
      const {error}=await c.auth.resend({type:'signup',email,options:{emailRedirectTo:AUTH_REDIRECT_URL}});
      if(error)throw error;
      message('أُعيد إرسال رسالة التأكيد. افتح أحدث رسالة واضغط رابط التأكيد فيها.');
    }catch(err){message(err.message||'تعذر إعادة إرسال رسالة التأكيد.',true)}
  }
  async function activateSession() {
    setStatus('☁ جارٍ تحميل المحل…');
    const {data, error} = await client.from('shop_members').select('shop_id,user_id,display_name,role,active,shops(id,name)').eq('user_id', session.user.id).eq('active', true);
    if (error) throw error;
    if (!data?.length) { shop = null; member = null; setStatus('☁ بانتظار ربط المحل'); openPanel(); return; }
    member = data[0]; shop = Array.isArray(member.shops) ? member.shops[0] : member.shops;
    if (!shop) throw new Error('تعذر قراءة بيانات المحل. تأكد من تطبيق ترحيلات قاعدة البيانات.');
    if (!['owner','accountant'].includes(member.role)) {
      setStatus('☁ الحساب متصل');
      panelShell(`<p class="hint">تم ربطك بمحل ${esc(shop.name)} بدور ${roleLabel(member.role)}. مزامنة حسابات المالك والمحاسب مفعلة في هذه المرحلة؛ إعداد مزامنة الكاشير والمندوب وصلاحيات الشاشات يجري استكماله.</p><button class="select" onclick="window.RaffCloud.signOut()">تسجيل الخروج</button>`);
      return;
    }
    await loadRemote({initial:true});
    subscribeRealtime();
    setStatus('☁ ' + shop.name, 'ok'); closePanel();
  }
  async function createShop() {
    try {
      const name = document.getElementById('raffShopName').value.trim(); if (name.length < 2) throw new Error('اكتب اسم المحل.');
      const {data, error} = await client.from('shops').insert({name,owner_user_id:session.user.id}).select('id,name').single();
      if (error) throw error; shop = data; member = {shop_id:data.id,role:'owner',display_name:'مالك المحل'};
      await loadRemote({initial:true,brandNew:true}); subscribeRealtime(); setStatus('☁ ' + shop.name, 'ok'); closePanel();
    } catch (err) { message(err.message || 'تعذر إنشاء المحل.', true); }
  }
  async function refreshMembership() {
    try { await ensureClient(); if (!session) { openPanel(); return; } await activateSession(); }
    catch (err) { message(err.message || 'تعذر تحديث العضوية.', true); }
  }

  function localRows() {
    const rows = new Map();
    for (const [type, key] of arrays) {
      const list = parse(key, []); if (!Array.isArray(list)) continue;
      let touched = false;
      list.forEach((item, index) => {
        if (!item._raffId) { item._raffId = stableId(type,item); touched = true; }
        const payload = {...item, _raffPos:index};
        rows.set(type + ':' + item._raffId, {entity_type:type,record_id:String(item._raffId),payload});
      });
      if (touched) localStorage.setItem(key, JSON.stringify(list));
    }
    const profile = parse('raff-profile', null);
    if (profile) rows.set('profile:main',{entity_type:'profile',record_id:'main',payload:profile});
    const tax = parse('raff-tax', null);
    if (tax) rows.set('tax_config:main',{entity_type:'tax_config',record_id:'main',payload:tax});
    const warehouses = parse('raff-warehouses', ['المستودع الرئيسي']);
    rows.set('warehouse:main',{entity_type:'warehouse',record_id:'main',payload:{warehouses,activeWarehouse:localStorage.getItem('raff-active-warehouse') || warehouses[0]}});
    const balances = parse('raff-opening-balances', null);
    if (balances) rows.set('opening_balance:main',{entity_type:'opening_balance',record_id:'main',payload:balances});
    const sequences = {doc:localStorage.getItem('raff-doc-seq') || '1',invoice:localStorage.getItem('raff-invoice-seq') || '1'};
    rows.set('setting:sequences',{entity_type:'setting',record_id:'sequences',payload:sequences});
    return rows;
  }
  function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')}}`;
    return JSON.stringify(value);
  }
  function same(a,b) { return canonical(a) === canonical(b); }
  function localMatchesRemote(rows) {
    const local=localRows();
    if(local.size!==rows.length)return false;
    return rows.every(r=>same(local.get(`${r.entity_type}:${r.record_id}`)?.payload,r.payload));
  }

  async function fetchRemoteRows() {
    const all = []; let from = 0, pageSize = 500;
    while (true) {
      const {data,error} = await client.from(APP_TABLE).select('entity_type,record_id,payload,created_by,updated_by,revision,updated_at').eq('shop_id',shop.id).order('entity_type').order('record_id').range(from,from+pageSize-1);
      if (error) throw error; all.push(...(data || [])); if (!data || data.length < pageSize) break; from += pageSize;
    }
    return all;
  }
  async function loadRemote({initial=false,brandNew=false}={}) {
    const rows = await fetchRemoteRows();
    if (pending && !brandNew) return;
    if (!rows.length && brandNew) {
      baseline = new Map(); await pushLocalNow(); return;
    }
    if (!rows.length) { setStatus('☁ لا توجد بيانات بعد'); return; }
    const alreadyCurrent=localMatchesRemote(rows);
    baseline = new Map(rows.map(r => [`${r.entity_type}:${r.record_id}`,{payload:r.payload,revision:Number(r.revision),created_by:r.created_by,updated_at:r.updated_at}]));
    writeRemoteToLocal(rows);
    if (!alreadyCurrent) location.reload();
  }
  function writeRemoteToLocal(rows) {
    const grouped = new Map();
    for (const row of rows) {
      if (!grouped.has(row.entity_type)) grouped.set(row.entity_type,[]);
      grouped.get(row.entity_type).push(row);
    }
    for (const [type,key] of arrays) {
      const list = (grouped.get(type)||[]).map(r=>({...r.payload,_raffId:r.record_id})).sort((a,b)=>Number(a._raffPos||0)-Number(b._raffPos||0));
      list.forEach(x=>delete x._raffPos);
      localStorage.setItem(key,JSON.stringify(list));
    }
    const getOne = type => grouped.get(type)?.find(r=>r.record_id==='main')?.payload;
    const profile=getOne('profile'); if(profile)localStorage.setItem('raff-profile',JSON.stringify(profile)); else localStorage.removeItem('raff-profile');
    const tax=getOne('tax_config'); if(tax)localStorage.setItem('raff-tax',JSON.stringify(tax));
    const warehouse=getOne('warehouse'); if(warehouse){localStorage.setItem('raff-warehouses',JSON.stringify(warehouse.warehouses||['المستودع الرئيسي']));localStorage.setItem('raff-active-warehouse',warehouse.activeWarehouse||warehouse.warehouses?.[0]||'المستودع الرئيسي')}
    const balances=getOne('opening_balance'); if(balances)localStorage.setItem('raff-opening-balances',JSON.stringify(balances)); else localStorage.removeItem('raff-opening-balances');
    const sequences=grouped.get('setting')?.find(r=>r.record_id==='sequences')?.payload;
    if(sequences){localStorage.setItem('raff-doc-seq',String(sequences.doc||'1'));localStorage.setItem('raff-invoice-seq',String(sequences.invoice||'1'))}
  }
  function localChanged() {
    if (!client || !session || !shop || !['owner','accountant'].includes(member?.role) || initializing) return;
    pending = true; setStatus('☁ بانتظار المزامنة'); clearTimeout(debounce); debounce = setTimeout(pushLocalNow, 650);
  }
  async function pushLocalNow() {
    if (syncing || !pending && baseline.size) return;
    if (!client || !session || !shop) return;
    syncing = true; pending = false;
    try {
      const local = localRows(), changes=[];
      for (const [key,row] of local) {
        const old=baseline.get(key); if(!old || !same(old.payload,row.payload)) changes.push({op:'upsert',entity_type:row.entity_type,record_id:row.record_id,payload:row.payload,expected_revision:old?.revision ?? null});
      }
      for (const [key,old] of baseline) if(!local.has(key)) {
        const split=key.indexOf(':'); changes.push({op:'delete',entity_type:key.slice(0,split),record_id:key.slice(split+1),expected_revision:old.revision});
      }
      if (!changes.length) { pending=false; setStatus('☁ ' + shop.name,'ok'); return; }
      for(let start=0;start<changes.length;start+=300){
        const batch=changes.slice(start,start+300);
        const {error}=await client.rpc('apply_shop_record_changes',{p_shop_id:shop.id,p_changes:batch});
        if(error) throw error;
        for(const change of batch){
          const key=`${change.entity_type}:${change.record_id}`;
          if(change.op==='delete')baseline.delete(key);
          else baseline.set(key,{payload:change.payload,revision:(change.expected_revision??0)+1,created_by:session.user.id});
        }
      }
      if(!pending) await loadRemote({initial:false});
      if(!pending) setStatus('☁ ' + shop.name,'ok');
    } catch(err) {
      pending=true;
      if(err.code==='40001'||String(err.message||'').includes('SYNC_CONFLICT')) {
        setStatus('☁ تعارض مزامنة');
        panelShell(`<p class="raff-cloud-error">وجد رفّ تعديلات أحدث من جهاز آخر. احتفظنا بتعديلات هذا الجهاز ولم نستبدلها تلقائيًا.</p><p class="hint">راجع الجهاز الآخر، ثم حمّل النسخة السحابية. لا تضغط حفظًا جديدًا قبل حل التعارض.</p><button class="primary" onclick="window.RaffCloud.reloadCloud()">تحميل أحدث بيانات المحل</button><button class="select" style="margin-top:8px;width:100%" onclick="window.RaffCloud.closePanel()">العودة</button>`);
      } else { setStatus('☁ تعذر التزامن'); console.error('Raff sync:',err); }
    } finally {
      syncing=false;
      if(pending && !document.getElementById('raffCloudPanel')?.classList.contains('open')) { clearTimeout(debounce); debounce=setTimeout(pushLocalNow,1200); }
    }
  }
  async function syncNow() { if(!shop)return; pending=true; await pushLocalNow(); if(!pending)message('اكتملت المزامنة.'); }
  async function reloadCloud() {
    if(!confirm('سيتم استبدال البيانات المحلية على هذا الجهاز بآخر نسخة سحابية. هل تريد المتابعة؟'))return;
    try { pending=false; await loadRemote({initial:false}); }
    catch(err) { message(err.message || 'تعذر تحميل بيانات المحل.',true); }
  }
  function subscribeRealtime() {
    if(realtime)client.removeChannel(realtime);
    realtime=client.channel('raff-shop-'+shop.id).on('postgres_changes',{event:'*',schema:'public',table:APP_TABLE,filter:`shop_id=eq.${shop.id}`},async()=>{
      if(syncing||pending||document.hidden)return;
      try { await loadRemote({initial:false}); } catch(err) { console.error('Raff realtime refresh:',err); }
    }).subscribe();
  }
  async function addMember() {
    try {
      const name=document.getElementById('raffMemberName').value.trim(),email=document.getElementById('raffMemberEmail').value.trim(),role=document.getElementById('raffMemberRole').value;
      if(name.length<2||!email.includes('@'))throw new Error('أدخل الاسم والبريد الإلكتروني المسجل للموظف.');
      const {error}=await client.rpc('owner_add_shop_member',{p_shop_id:shop.id,p_email:email,p_display_name:name,p_role:role}); if(error)throw error;
      message('تم ربط الحساب بالمحل. يمكن للموظف تسجيل الدخول من جهازه.'); await listMembers();
    }catch(err){message(err.message||'تعذرت إضافة المستخدم. تأكد أنه أنشأ حسابًا أولًا.',true)}
  }
  async function listMembers() {
    const el=document.getElementById('raffMembersList'); if(!el||!shop)return;
    const {data,error}=await client.from('shop_members').select('display_name,role,active').eq('shop_id',shop.id).order('created_at');
    if(error){el.innerHTML=`<p class="raff-cloud-error">تعذر قراءة قائمة الحسابات.</p>`;return}
    el.innerHTML=`<div style="margin-top:15px"><b>حسابات المحل</b>${(data||[]).map(x=>`<div class="saved-order"><b>${esc(x.display_name)}</b><small>${roleLabel(x.role)} · ${x.active?'نشط':'موقوف'}</small></div>`).join('')}</div>`;
  }
  const entityLabels={product:'منتج',customer:'عميل',supplier:'مورد',order:'طلب/فاتورة',quote:'عرض سعر',business_doc:'مستند محاسبي',production_recipe:'وصفة تصنيع',profile:'ملف المحل',tax_config:'إعداد ضريبي',warehouse:'مستودع',opening_balance:'رصيد افتتاحي',setting:'إعداد'};
  const fieldLabels={name:'الاسم',price:'السعر',wholesalePrice:'سعر الجملة',stockQty:'الكمية',stockByWarehouse:'المخزون حسب المستودع',cat:'التصنيف',sku:'الباركود/الرمز',customer:'العميل',supplier:'المورد',total:'الإجمالي',status:'الحالة',paymentMethod:'طريقة الدفع',lines:'الأصناف',amount:'المبلغ',cashDelta:'حركة النقد',date:'التاريخ',warehouse:'المستودع',rate:'نسبة الضريبة',vatNumber:'الرقم الضريبي',phone:'الجوال',address:'العنوان',discountPct:'الخصم',qty:'الكمية',unitPrice:'سعر الوحدة',dueDate:'تاريخ الاستحقاق',active:'حالة الحساب',role:'الصلاحية'};
  function recordLabel(type,data,id){if(!data)return id;return data.name||data.invoiceNo||data.docNo||data.party||data.customer||data.type||id}
  function auditDetails(event){
    const data=event.action==='delete'?event.before_data:event.after_data;
    if(event.action==='insert')return `السجل: ${esc(recordLabel(event.entity_type,data,event.record_id))}`;
    if(event.action==='delete')return `السجل المحذوف: ${esc(recordLabel(event.entity_type,data,event.record_id))}`;
    const before=event.before_data||{},after=event.after_data||{},keys=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>canonical(before[k])!==canonical(after[k])&&k!=='_raffPos');
    return keys.length?`الحقول المعدلة: ${keys.slice(0,6).map(k=>esc(fieldLabels[k]||k)).join('، ')}${keys.length>6?'…':''}`:'تم حفظ تعديل';
  }
  function renderAudit(){
    const host=document.getElementById('raffAuditContainer');if(!host)return;
    const actionLabels={insert:'إضافة',update:'تعديل',delete:'حذف'};
    const rows=auditRows.map(e=>{
      const date=new Intl.DateTimeFormat('ar-SA-u-ca-gregory',{timeZone:'Asia/Riyadh',year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(e.occurred_at));
      return `<div class="saved-order"><div style="display:flex;justify-content:space-between;gap:8px"><b>${esc(actionLabels[e.action]||e.action)} ${esc(entityLabels[e.entity_type]||e.entity_type)}</b><small>${esc(date)}</small></div><small>بواسطة: ${esc(auditNames.get(e.actor_user_id)||'حساب غير معروف')}</small><small>${auditDetails(e)}</small></div>`;
    }).join('');
    host.innerHTML=`<div style="margin-top:10px"><b>آخر نشاطات المحل</b>${rows||'<p class="hint">لا توجد عمليات مسجلة حتى الآن.</p>'}${auditHasMore?'<button class="select" style="width:100%" onclick="window.RaffCloud.loadMoreAudit()">عرض المزيد</button>':''}</div>`;
  }
  async function showAudit(){
    const host=document.getElementById('raffAuditContainer');if(host)host.innerHTML='<p class="hint">جارٍ تحميل سجل النشاط…</p>';
    auditRows=[];auditNames.clear();auditOffset=0;auditHasMore=true;await loadMoreAudit();
  }
  async function loadMoreAudit(){
    if(auditBusy||!shop||!['owner','accountant'].includes(member?.role))return;auditBusy=true;
    try{
      const [events,members]=await Promise.all([
        client.from('audit_events').select('id,entity_type,record_id,action,actor_user_id,occurred_at,before_data,after_data').eq('shop_id',shop.id).order('occurred_at',{ascending:false}).range(auditOffset,auditOffset+49),
        client.from('shop_members').select('user_id,display_name').eq('shop_id',shop.id)
      ]);
      if(events.error)throw events.error;if(members.error)throw members.error;
      for(const m of members.data||[])auditNames.set(m.user_id,m.display_name);
      const batch=events.data||[];auditRows.push(...batch);auditOffset+=batch.length;auditHasMore=batch.length===50;renderAudit();
    }catch(err){const host=document.getElementById('raffAuditContainer');if(host)host.innerHTML=`<p class="raff-cloud-error">تعذر تحميل سجل النشاط: ${esc(err.message||'تحقق من صلاحيات قاعدة البيانات.')}</p>`}
    finally{auditBusy=false}
  }
  async function signOut() {
    try { if(realtime)await client.removeChannel(realtime); await client.auth.signOut(); }
    finally { session=null; shop=null; member=null; baseline.clear();pending=false;setStatus('☁ تسجيل الدخول');openPanel(); }
  }
  async function resetConnection() {
    if(!confirm('سيتم فصل هذا الجهاز عن إعداد الاتصال، مع بقاء نسخة البيانات المحلية.'))return;
    await signOut(); client=null;localStorage.removeItem(CONFIG_KEY);openPanel();
  }
  async function init() {
    ensureUi();
    const original=window.persist;
    if(typeof original==='function')window.persist=function(...args){const result=original.apply(this,args);localChanged();return result};
    try {
      const cfg=parse(CONFIG_KEY,{}); if(!cfg.url||!cfg.key){setStatus('☁ ربط الأجهزة');return;}
      initializing=true; await ensureClient();
      if(session) await activateSession(); else setStatus('☁ تسجيل الدخول');
    } catch(err) { setStatus('☁ غير متصل'); console.error('Raff cloud init:',err); }
    finally { initializing=false; }
  }
  window.RaffCloud={init,openPanel,closePanel,connect,signIn,signUp,resendConfirmation,createShop,refreshMembership,addMember,syncNow,reloadCloud,showAudit,loadMoreAudit,signOut,resetConnection};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();

