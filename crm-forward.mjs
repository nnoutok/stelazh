// Node only. The site never accepts a CRM address, token or callback URL from a visitor.
import { createHash, hkdfSync } from 'node:crypto';
const hub = 'https://drop-crm.onrender.com';
const renderURL = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.onrender\.com\/?$/i;

export function createSiteLink(env, config, product) {
  const manualURL = env.LANDING_CRM_URL?.trim().replace(/\/$/, '');
  if (manualURL && manualURL !== hub) return {mode:'manual'};
  const url = env.RENDER_EXTERNAL_URL?.trim();
  if (!config || product.shop_name !== 'Дім плюс+' || !renderURL.test(url)) return {mode:'preview'};
  const origin = new URL(url).origin;
  // Only a domain-separated, site-specific key goes to the pinned CRM, never the Telegram credential.
  const bytes = hkdfSync('sha256', config.token, 'landing-crm/site/v1', JSON.stringify([origin,hub]), 32);
  const key = 'site1_' + Buffer.from(bytes).toString('base64url');
  const fingerprint = createHash('sha256').update(key).digest('hex');
  const name = String(product.name || '').trim().slice(0,120);
  return {origin, hub, name, key, fingerprint, lastState:null, pending:null, checked:0};
}

async function readState(link, send) {
  const response = await send(link.hub + '/api/site-status', {
    method:'GET', redirect:'error', signal:AbortSignal.timeout(3500),
    headers:{Authorization:'Bearer ' + link.key, Accept:'application/json'}
  });
  if (!response.ok) throw Error('CRM unavailable.');
  const {state} = await response.json();
  if (!['active','paused','unlinked'].includes(state)) throw Error('Unknown CRM status.');
  link.lastState = state;
  return state;
}
function siteState(link, send) {
  if (!link.pending) link.pending = readState(link, send).finally(() => { link.pending = null; });
  return link.pending;
}

// Start the first status lookup while the visitor reads the page. Never block the HTML.
export function warmSite(link, send=fetch) {
  if (link.mode || Date.now()-(link.warmed || 0) < 120000) return;
  link.warmed = Date.now();
  siteState(link, send).catch(() => {});
}

export async function describeSite(link, verify, send=fetch) {
  if (link.mode) return {mode:link.mode};
  const {origin, hub, name, fingerprint} = link;
  const result = {version:1, origin, hub, name, fingerprint};
  if (verify) {
    if (Date.now()-link.checked < 1000) return {...result,state:'busy'};
    link.checked = Date.now();
    try { result.state = await siteState(link, send); }
    catch { result.state = 'unavailable'; }
  }
  return result;
}

export async function forwardLead(env, lead, send=fetch) {
  let base=env.LANDING_CRM_URL?.trim(),token=env.LANDING_CRM_TOKEN?.trim();
  const link = env.siteLink;
  if (link && !link.mode) {
    let state;
    try { state = await siteState(link, send); }
    catch {
      // Never share buyer details without an active pairing.
      if (link.lastState === 'active') throw Error('CRM status could not be confirmed.');
      return {warning:true};
    }
    if (state === 'paused') return false;
    if (state === 'active') {
      base = link.hub;
      token = link.key;
    } else if (!base || !token) return false;
  }
  if (!base && !token) return false;
  if(!base||!token||token.length<32)throw Error('CRM configuration incomplete.');
  const url=new URL(base);
  const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if((url.protocol!=='https:'&&!(local&&url.protocol==='http:'))||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('Invalid CRM origin.');
  const payload={...lead,source:env.LANDING_CRM_SOURCE?.trim()||lead.source,landing:env.LANDING_CRM_NAME?.trim()||lead.landing};
  let response;
  try{
    response=await send(url.origin+'/api/intake',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(payload)});
    const result=await response.json();
    if(!response.ok||result.ok!==true)throw Error('CRM rejected request.');
  }catch{throw Error('CRM delivery could not be confirmed.');}
  return true;
}