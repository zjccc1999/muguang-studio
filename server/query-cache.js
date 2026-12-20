const DEFAULT_STATEMENT_CACHE_SIZE = 256;

export function createStatementCache(database, maxSize = DEFAULT_STATEMENT_CACHE_SIZE) {
  if (!database || typeof database.prepare !== 'function') {
    throw new TypeError('database must expose prepare(sql)');
  }
  if (!Number.isInteger(maxSize) || maxSize < 1) {
    throw new RangeError('maxSize must be a positive integer');
  }

  const statements = new Map();
  const counters = { hits: 0, misses: 0, evictions: 0 };

  function prepare(sql) {
    let statement = statements.get(sql);
    if (statement) {
      counters.hits += 1;
      statements.delete(sql);
      statements.set(sql, statement);
      return statement;
    }

    counters.misses += 1;
    statement = database.prepare(sql);
    statements.set(sql, statement);
    if (statements.size > maxSize) {
      statements.delete(statements.keys().next().value);
      counters.evictions += 1;
    }
    return statement;
  }

  return {
    prepare,
    get size() { return statements.size; },
    get maxSize() { return maxSize; },
    stats() { return { ...counters, size: statements.size, maxSize }; }
  };
}
