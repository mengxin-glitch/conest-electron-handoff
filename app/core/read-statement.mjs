// Cache compiled SELECT statements on their own connection. Bindings and rows
// are fresh on every call, including after a restart or a withdrawal.
const connections = new WeakMap();
const LIMIT = 96;

export function prepareRead(db, sql) {
  let cache = connections.get(db);
  if (!cache) {
    cache = new Map();
    connections.set(db, cache);
  }
  let statement = cache.get(sql);
  if (statement) return statement;
  if (!/^SELECT\s/i.test(sql.trimStart())) throw TypeError('prepareRead expects a static SELECT');
  statement = db.prepare(sql);
  if (cache.size >= LIMIT) cache.delete(cache.keys().next().value);
  cache.set(sql, statement);
  return statement;
}
