import '../core/features/index.mjs';
// Synthetic reversible encoding for tests only, never used by the application.
export function fakeVault(){let store;const encode=value=>'synthetic-sealed:'+Buffer.from(value).toString('base64');return{
  bind(value){store=value;},async encrypt(value){return encode(value);},
  async get(key){const value=store.setting('secret:'+key);if(!value)return'';if(!value.startsWith('synthetic-sealed:'))throw new Error('synthetic credential unreadable');return Buffer.from(value.slice('synthetic-sealed:'.length),'base64').toString();},
  async set(key,value){store.setSetting('secret:'+key,encode(value));}
};}
