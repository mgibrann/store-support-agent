export function makeClient(base, headers = {}) {
  return async function call(method, path, body, extra = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, data }
  }
}

export function ok(res, what) {
  if (res.status >= 300) throw new Error(`${what}: HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 400)}`)
  return res.data
}

const results = []
export function check(name, passed, detail = '') {
  results.push(passed)
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}
export function summary() {
  const failed = results.filter((r) => !r).length
  console.log(`\n${results.length - failed} passed, ${failed} failed`)
  process.exitCode = failed ? 1 : 0
}
