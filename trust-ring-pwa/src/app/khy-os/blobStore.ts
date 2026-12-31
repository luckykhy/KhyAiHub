export function openBlobDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null)
      return
    }
    try {
      const request = indexedDB.open('khy-os-files', 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function saveBlobData(id: string, data: string): Promise<boolean> {
  const db = await openBlobDb()
  if (!db) return false
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction('blobs', 'readwrite')
      tx.objectStore('blobs').put(data, id)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

export async function readBlobData(id: string): Promise<string | null> {
  const db = await openBlobDb()
  if (!db) return null
  return await new Promise((resolve) => {
    try {
      const request = db.transaction('blobs', 'readonly').objectStore('blobs').get(id)
      request.onsuccess = () => resolve(typeof request.result === 'string' ? request.result : null)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function deleteBlobData(id: string): Promise<void> {
  const db = await openBlobDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction('blobs', 'readwrite')
      tx.objectStore('blobs').delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}
