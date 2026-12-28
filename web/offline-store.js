const DATABASE = 'adwa-offline-v1';
const VERSION = 1;

// A complete owner snapshot and its immutable operation queue share one record.
// Reading/modifying that record in one IndexedDB transaction prevents lost writes
// between tabs, including when a late acknowledgement meets a newer local edit.
export async function openOfflineStore() {
  if (!globalThis.indexedDB) throw new Error('This browser does not provide offline storage.');
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('owners')) db.createObjectStore('owners', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Offline storage could not be opened.'));
    request.onblocked = () => reject(new Error('Close other ADWA tabs to finish updating offline storage.'));
  });
  database.onversionchange = () => database.close();

  function read(storeName, key) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readonly');
      const request = transaction.objectStore(storeName).get(key);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
      transaction.onabort = () => reject(transaction.error || new Error('Offline storage read failed.'));
    });
  }

  function mutate(storeName, key, update) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      let result;
      let failure;
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          result = update(request.result ?? null);
          if (result && typeof result.then === 'function') throw new Error('Offline storage updates must be synchronous.');
          if (result === null) store.delete(key);
          else if (result !== undefined) store.put(result);
        } catch (error) { failure = error; transaction.abort(); }
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => { failure ||= transaction.error; };
      transaction.onabort = () => reject(failure || transaction.error || new Error('Changes could not be saved on this device.'));
    });
  }

  return {
    getMeta: key => read('meta', key).then(row => row?.value ?? null),
    setMeta: (key, value, current = () => true) => mutate('meta', key, () => current() ? { key, value } : undefined),
    getOwner: id => read('owners', id),
    mutateOwner: (id, update) => mutate('owners', id, update),
    async clearOwner(id, current = () => true) {
      await mutate('owners', id, () => current() ? null : undefined);
      await mutate('meta', 'activeOwner', row => current() && row?.value === id ? null : undefined);
    },
    async clientId(create) {
      const row = await mutate('meta', 'clientId', existing => existing || { key: 'clientId', value: create() });
      return row.value;
    },
    async acquireLease(holder, duration = 45000) {
      let acquired = false;
      await mutate('meta', 'syncLease', row => {
        if (!row || row.value.until <= Date.now() || row.value.holder === holder) {
          acquired = true;
          return { key: 'syncLease', value: { holder, until: Date.now() + duration } };
        }
        return undefined;
      });
      return acquired;
    },
    async releaseLease(holder) {
      await mutate('meta', 'syncLease', row => row?.value.holder === holder ? null : undefined);
    },
    close: () => database.close(),
  };
}
