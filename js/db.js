const DB_NAME = 'LeggioPDF_Monochrome_DB';
const DB_VERSION = 2;
let db = null;
let openPromise = null;

export function initDB() {
  if (db) return Promise.resolve(db);
  if (openPromise) return openPromise;

  openPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('folders')) d.createObjectStore('folders', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('scores')) d.createObjectStore('scores', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('annotations')) d.createObjectStore('annotations', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('setlists')) d.createObjectStore('setlists', { keyPath: 'id' });
    };
    req.onsuccess = (e) => {
      db = e.target.result;
      openPromise = null;
      db.onclose = () => {
        db = null;
      };
      db.onversionchange = () => {
        db.close();
        db = null;
      };
      resolve(db);
    };
    req.onerror = (e) => {
      openPromise = null;
      reject(e.target.error);
    };
  });

  return openPromise;
}

async function runTx(op) {
  let database = await initDB();
  try {
    return await op(database);
  } catch (err) {
    if (err && (err.name === 'InvalidStateError' || err.name === 'TransactionInactiveError')) {
      db = null;
      database = await initDB();
      return await op(database);
    }
    throw err;
  }
}

export function dbPut(store, item) {
  return runTx((database) => new Promise((resolve, reject) => {
    const tx = database.transaction(store, 'readwrite');
    tx.objectStore(store).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e.target.error);
  }));
}

export function dbGet(store, key) {
  return runTx((database) => new Promise((resolve, reject) => {
    const tx = database.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = (e) => reject(e.target.error);
  }));
}

export function dbGetAll(store) {
  return runTx((database) => new Promise((resolve, reject) => {
    const tx = database.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = (e) => reject(e.target.error);
  }));
}

export function dbDelete(store, key) {
  return runTx((database) => new Promise((resolve, reject) => {
    const tx = database.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e.target.error);
  }));
}
