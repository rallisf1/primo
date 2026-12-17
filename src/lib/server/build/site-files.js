export const siteBuckets = ['sites', 'images', 'files']

export async function listSiteFiles(bucket, path) {
  const files = []
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await bucket.list(path, { limit: 100, offset, sortBy: { column: 'name', order: 'asc' } })
    if (error) throw error
    for (const entry of data) {
      const key = `${path}/${entry.name}`
      if (entry.id) files.push(key)
      else files.push(...await listSiteFiles(bucket, key))
    }
    if (data.length < 100) return files
  }
}

export async function removeSiteFiles(storage, id) {
  for (const name of siteBuckets) {
    const bucket = storage.from(name)
    const files = await listSiteFiles(bucket, id)
    for (let offset = 0; offset < files.length; offset += 100) {
      const { error } = await bucket.remove(files.slice(offset, offset + 100))
      if (error) throw error
    }
  }
}
