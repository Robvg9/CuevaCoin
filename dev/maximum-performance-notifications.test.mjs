import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../js/data/notifications.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('export function suscribirRealtimeNotificaciones');
const end = source.indexOf('// ============================================\n// PREFERENCIAS DE NOTIFICACIONES',start);
assert.ok(start>=0 && end>start);
const body=source.slice(start,end).replace('export function','function');
const channels=[],timeouts=new Map(),win={};
let sequence=0,badge=0,session={id:'synthetic-user'};
const client={
  channel(){const channel={on(_event,_filter,fn){this.payload=fn;return this},subscribe(fn){this.status=fn;return this}};channels.push(channel);return channel},
  removeChannel(channel){channel.status('CLOSED')}
};
const subscribe=new Function('_client','window','document','sessionStorage','setTimeout','clearTimeout','setInterval','clearInterval','console','actualizarBadgeNotificaciones',body+'\nreturn suscribirRealtimeNotificaciones;')(
  ()=>client,win,{getElementById(){return null},visibilityState:'visible'},
  {getItem(){return JSON.stringify(session)}},
  fn=>{const id=++sequence;timeouts.set(id,fn);return id},id=>timeouts.delete(id),
  ()=>1,()=>{},{error(){},warn(){}},()=>badge++
);
function fire(){for(const [id,fn] of [...timeouts]){if(timeouts.delete(id))fn()}}
subscribe('synthetic-user');
for(const status of ['CHANNEL_ERROR','TIMED_OUT','CLOSED'])channels[0].status(status);
assert.equal(timeouts.size,1,'one retry for repeated failures');
channels[0].status('SUBSCRIBED');
assert.equal(timeouts.size,0,'cancel retry on recovery');
fire();assert.equal(channels.length,1,'no unnecessary reconnect');
channels[0].status('CHANNEL_ERROR');fire();
assert.equal(channels.length,2,'current failure still reconnects');
channels[0].status('CLOSED');assert.equal(timeouts.size,0,'retired status ignored');
channels[0].payload({new:{}});assert.equal(badge,0,'retired payload ignored');
channels[1].payload({new:{}});assert.equal(badge,1,'active payload preserved');
let sounds = 0;
win.reproducirAvisoNotificacion = () => sounds++;
for (let i = 0; i < 99; i++) channels[1].payload({new:{}});
assert.equal(badge, 1, 'one in-flight badge read');
await new Promise(resolve => setImmediate(resolve));
assert.equal(badge, 2, 'one trailing read for a burst of 100 inserts');
assert.equal(sounds, 99, 'each subsequent insert keeps its own event effects');
channels[1].payload({new:{}});
channels[1].payload({new:{}});
channels[1].status('TIMED_OUT');session=null;win.notifRealtimeChannel=null;fire();
await new Promise(resolve => setImmediate(resolve));
assert.equal(badge, 3, 'no trailing reads on retired channels');
assert.equal(channels.length,2,'logout does not reconnect');

// Real badge code with out-of-order, user-scoped responses.
const reads = [];
const state = {};
const db = {from(table) {
  assert.equal(table, 'notificaciones');
  const filters = [];
  return {
    select() { return this; },
    eq(key, value) {
      filters.push([key, value]);
      if (filters.length === 1) return this;
      return new Promise(resolve => reads.push({resolve, filters}));
    }
  };
}};
const badgeSource = source.slice(source.indexOf('let badgeRequest'), start);
const refresh = new Function('_client', 'window', 'document',
  badgeSource.replace('export async function', 'async function') + '\nreturn actualizarBadgeNotificaciones;'
)(() => db, state, {getElementById(){return null}});
const first = refresh('A'), last = refresh('B');
assert.deepEqual(reads[1].filters, [['usuario_id','B'],['leida',false]]);
reads[1].resolve({count:0});
await last;
reads[0].resolve({count:1});
await first;
assert.equal(state.hayNotifSinLeerGlobal, false, 'an older response cannot overwrite the new account');
state.notifPollUsuarioId = 'B';
const onLogout = refresh('B');
state.notifPollUsuarioId = null;
reads[2].resolve({count:1});
await onLogout;
assert.equal(state.hayNotifSinLeerGlobal, false, 'logout invalidates an in-flight badge read');
console.log('PERF_NOTIFICATIONS_RETRY_PASS');
