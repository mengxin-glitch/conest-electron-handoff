// The caller supplies Electron safeStorage and the current Store. No fallback
// to plaintext or another role's credential is permitted here.
export function createProtectedVault(storage, getStore) {
  const vault = {
    async get(key) {
      const value = getStore().setting('secret:' + key);
      if (!value) return '';
      try {
        const decoded = await storage.decryptStringAsync(Buffer.from(value, 'base64'));
        return decoded.result;
      } catch {
        throw new Error('本机凭证无法读取，请重新设置');
      }
    },
    async encrypt(value) {
      if (!(await storage.isAsyncEncryptionAvailable())) throw new Error('系统凭证保护暂时不可用，没有明文保存密钥');
      const data = await storage.encryptStringAsync(value);
      return data.toString('base64');
    },
    async set(key, value) {
      getStore().setSetting('secret:' + key, await vault.encrypt(value));
    },
  };
  return vault;
}
