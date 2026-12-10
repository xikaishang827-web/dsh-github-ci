import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'

const API = 'https://api.github.com'
const API_VERSION = '2022-11-28'
const DEFAULT_REPO = 'xikaishang827-web/dsh-cloud-lab'

/** Token locations tried in order after config.token and GITHUB_TOKEN. */
const TOKEN_FILES = [
  '/data/storage/el2/base/haps/entry/files/gh_token',
  '/data/storage/el2/base/haps/tablet/files/gh_token',
]

const ACTIONS = ['status', 'runs', 'run', 'logs', 'runners', 'workflows', 'pages', 'repo', 'dispatch']

const MAX_LOG_CHARS = 2_000_000

function clip(text, max = 200) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function resolveToken(config) {
  if (typeof config?.token === 'string' && config.token.trim()) return config.token.trim()
  const env = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  if (typeof env === 'string' && env.trim()) return env.trim()
  const candidates = [config?.tokenFile, ...TOKEN_FILES].filter((p) => typeof p === 'string' && p)
  for (const file of candidates) {
    try {
      const value = readFileSync(file, 'utf8').trim()
      if (value) return value
    } catch {
      // try the next location
    }
  }
  throw new Error(
    `No GitHub token found. Put a fine-grained token in one of ${TOKEN_FILES.join(' or ')}, set GITHUB_TOKEN, or pass config.token.`,
  )
}

function headers(token) {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': 'dsh-github-ci',
    'x-github-api-version': API_VERSION,
  }
}

function combinedSignal(signal, ms = 30_000) {
  const parts = [signal]
  if (typeof AbortSignal.timeout === 'function') parts.push(AbortSignal.timeout(ms))
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(parts)
  return signal
}

/** One HTTP GET over node:http(s); global fetch needs WebAssembly, which this runtime may lack. */
function send(url, requestHeaders, signal, method = 'GET', payload) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    if (target.protocol !== 'https:') {
      reject(new Error(`Refusing non-HTTPS request to ${url}`))
      return
    }
    const req = httpsRequest(target, { method, headers: requestHeaders, signal }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

/** Follow redirects, dropping the token when the hop leaves the API host. */
async function get(url, requestHeaders, signal, hops = 6) {
  let current = url
  let currentHeaders = requestHeaders
  for (let hop = 0; hop <= hops; hop++) {
    const res = await send(current, currentHeaders, signal)
    if (res.status >= 300 && res.status < 400 && res.location) {
      const next = new URL(res.location, current)
      if (next.host !== new URL(current).host) {
        const { authorization: _dropped, ...rest } = currentHeaders
        currentHeaders = rest
      }
      current = next.toString()
      continue
    }
    return res
  }
  throw new Error(`Too many redirects for ${url}`)
}

async function apiJson(path, token, signal) {
  const res = await get(API + path, headers(token), signal)
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GitHub API ${res.status} on ${path}${res.body.length ? `: ${clip(res.body.toString('utf8'))}` : ''}`)
  }
  return JSON.parse(res.body.toString('utf8'))
}

async function apiPost(path, payload, token, signal) {
  const body = Buffer.from(JSON.stringify(payload))
  const res = await send(
    API + path,
    { ...headers(token), 'content-type': 'application/json', 'content-length': String(body.length) },
    signal,
    'POST',
    body,
  )
  if (res.status !== 204 && (res.status < 200 || res.status >= 300)) {
    throw new Error(`GitHub API ${res.status} on ${path}${res.body.length ? `: ${clip(res.body.toString('utf8'))}` : ''}`)
  }
  return res.status
}

async function apiBytes(path, token, signal) {
  const res = await get(API + path, headers(token), signal)
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GitHub API ${res.status} on ${path}${res.body.length ? `: ${clip(res.body.toString('utf8'))}` : ''}`)
  }
  return res.body
}

function stripLogNoise(line) {
  return line
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z ?/, '')
    .trimEnd()
}

/** Prefer the failing step's own output over post-job cleanup noise. */
function failureSection(text, tailCount) {
  const raw = text.split(/\r?\n/).filter((line) => line.length > 0)
  const errors = []
  for (let i = 0; i < raw.length; i++) if (raw[i].includes('##[error]')) errors.push(i)
  if (errors.length > 0) {
    const first = errors[0]
    let start = 0
    for (let i = first; i >= 0; i--) {
      if (raw[i].includes('##[group]')) {
        start = i
        break
      }
    }
    const end = Math.min(raw.length, errors[errors.length - 1] + 2)
    let slice = raw.slice(start, end)
    let truncated = false
    const cap = Math.max(tailCount, 120)
    if (slice.length > cap) {
      slice = slice.slice(-cap)
      truncated = true
    }
    return {
      label: `failing step output, ${slice.length} lines${truncated ? ' (section shortened)' : ''}`,
      lines: slice.map(stripLogNoise),
      truncated,
    }
  }
  const tail = tailLines(text, tailCount)
  return {
    label: `last ${tail.lines.length} lines${tail.truncated ? ' (truncated)' : ''}`,
    lines: tail.lines.map(stripLogNoise),
    truncated: tail.truncated,
  }
}

function tailLines(text, count) {
  const lines = text.split(/\r?\n/)
  if (lines.length <= count) return { lines, truncated: false }
  return { lines: lines.slice(-count), truncated: true }
}

function runLine(run) {
  const state = run.conclusion ?? run.status
  return `${run.name} #${run.run_number} ${state} ${run.head_branch ?? ''} ${run.created_at ?? ''} ${run.html_url ?? ''}`.replace(/\s+/g, ' ').trim()
}

function latestPerWorkflow(runs) {
  const seen = new Map()
  for (const run of runs) if (!seen.has(run.name)) seen.set(run.name, run)
  return [...seen.values()]
}

const BRIDGE_FILE_CANDIDATES = [
  process.env.DSH_HOME ? join(process.env.DSH_HOME, 'bridge.json') : null,
  '/data/storage/el2/base/haps/tablet/files/dsh/home/bridge.json',
].filter(Boolean)

/** Resolve the PC bridge endpoint from config, then environment, then $DSH_HOME/bridge.json. */
function bridgeConfig(config) {
  if (typeof config?.bridgeUrl === 'string' && config.bridgeUrl.trim()) {
    return { url: config.bridgeUrl.trim().replace(/\/$/, ''), token: String(config.bridgeToken ?? '') }
  }
  if (typeof process.env.DSH_BRIDGE_URL === 'string' && process.env.DSH_BRIDGE_URL.trim()) {
    return { url: process.env.DSH_BRIDGE_URL.trim().replace(/\/$/, ''), token: String(process.env.DSH_BRIDGE_TOKEN ?? '') }
  }
  for (const file of BRIDGE_FILE_CANDIDATES) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof data.url === 'string' && data.url.trim()) {
        return { url: data.url.trim().replace(/\/$/, ''), token: String(data.token ?? '') }
      }
    } catch {
      // try the next candidate
    }
  }
  throw new Error(
    'No PC bridge configured. Run the pc-bridge-install workflow, then write {"url":"http://<pc-ip>:7788","token":"..."} to $DSH_HOME/bridge.json.',
  )
}

/** Minimal HTTP/1.1 over node:net; node:http is unusable where WebAssembly is off. */
async function httpOverNet(target, method, headers, body) {
  const net = await import('node:net')
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: target.hostname, port: Number(target.port || 80) }, () => {
      const lines = [`${method} ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`, 'Connection: close', 'User-Agent: dsh-pc-run']
      for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`)
      if (body) lines.push(`Content-Length: ${body.length}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (body) socket.write(body)
    })
    const chunks = []
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('end', () => {
      const buf = Buffer.concat(chunks)
      const split = buf.indexOf('\r\n\r\n')
      if (split < 0) return reject(new Error('malformed HTTP response from the PC bridge'))
      const head = buf.subarray(0, split).toString('latin1').split('\r\n')
      const status = Number(head[0].split(' ')[1])
      const headersOut = {}
      for (const line of head.slice(1)) {
        const index = line.indexOf(':')
        if (index > 0) headersOut[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
      }
      const raw = buf.subarray(split + 4)
      let text = raw.toString('utf8')
      if (String(headersOut['transfer-encoding'] ?? '').includes('chunked')) {
        const parts = []
        let offset = 0
        while (offset < raw.length) {
          const lineEnd = raw.indexOf('\r\n', offset)
          if (lineEnd < 0) break
          const size = Number.parseInt(raw.subarray(offset, lineEnd).toString('latin1'), 16)
          if (!Number.isFinite(size) || size <= 0) break
          parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size))
          offset = lineEnd + 2 + size + 2
        }
        text = Buffer.concat(parts).toString('utf8')
      }
      resolve({ status, text })
    })
    socket.on('error', (error) => reject(new Error(`PC bridge unreachable at ${target.host}: ${error.message}`)))
    socket.setTimeout(90000, () => {
      socket.destroy()
      reject(new Error(`PC bridge at ${target.host} did not answer within 90 s`))
    })
  })
}

async function bridgeCall(config, method, path, payload) {
  const { url, token } = bridgeConfig(config)
  const target = new URL(path, url)
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload))
  const headers = {
    'x-bridge-token': token,
    ...(body ? { 'content-type': 'application/json' } : {}),
  }
  let response
  if (target.protocol === 'https:') {
    const https = await import('node:https')
    response = await new Promise((resolve, reject) => {
      const req = https.request(target, { method, headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) } }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      if (body) req.write(body)
      req.end()
    })
  } else {
    response = await httpOverNet(target, method, headers, body)
  }
  if (response.status === 401) throw new Error('PC bridge rejected the token; update $DSH_HOME/bridge.json.')
  if (response.status !== 200) throw new Error(`PC bridge HTTP ${response.status}: ${response.text.slice(0, 300)}`)
  try {
    return JSON.parse(response.text)
  } catch {
    throw new Error(`PC bridge returned non-JSON: ${response.text.slice(0, 300)}`)
  }
}

function pcRunTool(config) {
  return {
    name: 'pc_run',
    description:
      'Run one command on the LAN PC (the dsh-bridge service) and return its exit code, stdout, and stderr. Use it for anything the tablet cannot do itself: pandas, pytest, LibreOffice with real fonts, Playwright, long scripts. The PC keeps its own state between calls, and each call takes about 0.1 to 1 second of overhead.',
    parameters: {
      cmd: {
        type: 'string',
        required: true,
        description: 'Command to run. Interpreted by the chosen shell; for python it is the script source.',
      },
      shell: {
        type: 'string',
        enum: ['powershell', 'cmd', 'python', 'node'],
        description: 'Interpreter. Defaults to powershell; python is the fastest for scripted work.',
      },
      cwd: {
        type: 'string',
        description: 'Working directory on the PC. Defaults to the PC user home.',
      },
      timeout_ms: {
        type: 'integer',
        description: 'Kill the command after this many milliseconds. Defaults to 120000, capped at 600000.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: typeof value?.summary === 'string' ? value.summary : JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      const input = args ?? {}
      if (typeof input.cmd !== 'string' || !input.cmd.trim()) throw new Error('pc_run requires cmd.')
      const shell = ['powershell', 'cmd', 'python', 'node'].includes(input.shell) ? input.shell : 'powershell'
      const started = Date.now()
      const result = await bridgeCall(config, 'POST', '/run', {
        cmd: input.cmd,
        shell,
        ...(typeof input.cwd === 'string' && input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
        timeout_ms: Number.isSafeInteger(input.timeout_ms) ? Math.min(600000, Math.max(1000, input.timeout_ms)) : 120000,
      })
      const elapsed = Date.now() - started
      const stdout = String(result.stdout ?? '').slice(0, 20000)
      const stderr = String(result.stderr ?? '').slice(0, 8000)
      const lines = [
        `${result.ok ? 'ok' : `exit ${result.code}`} · ${shell} on the PC · ${elapsed} ms${result.timed_out ? ' · TIMED OUT' : ''}`,
        stdout.trim() ? `--- stdout\n${stdout.trimEnd()}` : '--- stdout empty',
      ]
      if (stderr.trim()) lines.push(`--- stderr\n${stderr.trimEnd()}`)
      return { action: 'run', summary: lines.join('\n'), code: result.code, stdout, stderr, elapsed_ms: elapsed, timed_out: result.timed_out === true }
    },
  }
}

function createTool(ctx, config) {
  return {
  name: 'github_ci',
  description:
    'Inspect the dsh-cloud-lab GitHub repository: recent workflow runs, one run\'s jobs and failed steps, the tail of a failed job log, self-hosted runner status, the workflow list, the Pages deployment, and repository metadata. Every action is read-only except dispatch, which starts a run of one existing workflow (typically a pc-*.yml job on the self-hosted PC runner) — dispatch only when the user asked for work to run there.',
  parameters: {
    action: {
      type: 'string',
      required: true,
      enum: ACTIONS,
      description:
        'status: pipeline overview (repository, runner, latest run per workflow, Pages). runs: recent runs, optionally filtered by workflow and branch. run: one run with its jobs and failed steps. logs: tail of one job log. runners: self-hosted runners. workflows: registered workflow files. pages: Pages deployment. repo: repository metadata.',
    },
    run_id: {
      type: 'integer',
      description: 'Run id. Required for run and logs.',
    },
    job_id: {
      type: 'integer',
      description: 'Job id for logs. Omit to use the first failed job of run_id.',
    },
    workflow: {
      type: 'string',
      description: 'Workflow file name such as ci.yml, or a numeric workflow id. Only for runs.',
    },
    branch: {
      type: 'string',
      description: 'Branch filter. Only for runs.',
    },
    repo: {
      type: 'string',
      description: 'owner/name override. Defaults to the configured repository.',
    },
    count: {
      type: 'integer',
      description: 'How many runs to list for runs. 1 to 30, defaults to 10.',
    },
    tail_lines: {
      type: 'integer',
      description: 'Log lines to return for logs. 10 to 400, defaults to 80.',
    },
    ref: {
      type: 'string',
      description: 'Branch or tag to run at. Only for dispatch; defaults to main.',
    },
    inputs: {
      type: 'array',
      items: { type: 'string' },
      description: 'Workflow inputs as "key=value" strings. Only for dispatch, and only when the workflow declares them.',
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) =>
      [{ type: 'text', text: typeof value?.summary === 'string' ? value.summary : JSON.stringify(value, null, 2) }],
  },
  async execute(args, exec) {
    const input = args ?? {}
    const action = String(input.action ?? '')
    if (!ACTIONS.includes(action)) throw new Error(`Unknown action "${action}". Use one of: ${ACTIONS.join(', ')}.`)
    const token = resolveToken(config)
    const repo = typeof input.repo === 'string' && input.repo.trim() ? input.repo.trim() : (config.repo || DEFAULT_REPO)
    const signal = combinedSignal(exec.signal)

    if (action === 'repo') {
      const info = await apiJson(`/repos/${repo}`, token, signal)
      const summary = [
        `${info.full_name} (${info.default_branch}, ${info.private ? 'private' : 'public'})`,
        `pushed ${info.pushed_at} · updated ${info.updated_at}`,
        `stars ${info.stargazers_count} · open issues ${info.open_issues_count}`,
        info.html_url,
      ].join('\n')
      return { action, summary, repo: info.full_name }
    }

    if (action === 'workflows') {
      const page = await apiJson(`/repos/${repo}/actions/workflows?per_page=100`, token, signal)
      const lines = (page.workflows ?? []).map((w) => `${w.path} · ${w.state} · ${w.name}`)
      return {
        action,
        summary: [`${repo}: ${page.total_count ?? lines.length} workflows`, ...lines].join('\n'),
        total: page.total_count,
      }
    }

    if (action === 'runners') {
      const page = await apiJson(`/repos/${repo}/actions/runners`, token, signal)
      const runners = page.runners ?? []
      const lines = runners.map(
        (r) => `${r.name} · ${r.status}${r.busy ? ' (busy)' : ''} · ${(r.labels ?? []).map((l) => l.name).join(', ')}`,
      )
      const online = runners.filter((r) => r.status === 'online').length
      return {
        action,
        summary: [`${repo}: ${online}/${runners.length} runners online`, ...lines].join('\n'),
        online,
        total: runners.length,
      }
    }

    if (action === 'pages') {
      try {
        const page = await apiJson(`/repos/${repo}/pages`, token, signal)
        return {
          action,
          summary: [`Pages ${page.html_url}`, `build_type ${page.build_type} · https enforced ${page.https_enforced}`].join('\n'),
          url: page.html_url,
        }
      } catch (error) {
        return { action, summary: `Pages unavailable: ${error.message}`, enabled: false }
      }
    }

    if (action === 'status') {
      const settled = await Promise.allSettled([
        apiJson(`/repos/${repo}`, token, signal),
        apiJson(`/repos/${repo}/actions/runners`, token, signal),
        apiJson(`/repos/${repo}/actions/runs?per_page=20`, token, signal),
        apiJson(`/repos/${repo}/pages`, token, signal),
      ])
      const [repoResult, runnerResult, runsResult, pagesResult] = settled
      const lines = []
      const problems = []
      if (repoResult.status === 'fulfilled') {
        const info = repoResult.value
        lines.push(`${info.full_name} (${info.default_branch}, ${info.private ? 'private' : 'public'}) pushed ${info.pushed_at}`)
      } else problems.push(`repo: ${repoResult.reason.message}`)
      if (runnerResult.status === 'fulfilled') {
        const runners = runnerResult.value.runners ?? []
        const online = runners.filter((r) => r.status === 'online')
        lines.push(
          `runner ${online.length}/${runners.length} online: ${runners.map((r) => `${r.name} ${r.status}${r.busy ? ' busy' : ''}`).join(', ') || 'none'}`,
        )
      } else problems.push(`runners: ${runnerResult.reason.message}`)
      if (runsResult.status === 'fulfilled') {
        const runs = runsResult.value.workflow_runs ?? []
        lines.push(`runs total ${runsResult.value.total_count}, latest per workflow:`)
        for (const run of latestPerWorkflow(runs)) lines.push(`  ${runLine(run)}`)
      } else problems.push(`runs: ${runsResult.reason.message}`)
      if (pagesResult.status === 'fulfilled') lines.push(`pages ${pagesResult.value.html_url}`)
      else problems.push(`pages: ${pagesResult.reason.message}`)
      if (problems.length) lines.push(`problems: ${problems.join(' | ')}`)
      return { action, summary: lines.join('\n'), problems }
    }

    if (action === 'runs') {
      const count = Number.isSafeInteger(input.count) ? Math.min(30, Math.max(1, input.count)) : 10
      const query = new URLSearchParams({ per_page: String(count) })
      if (typeof input.branch === 'string' && input.branch.trim()) query.set('branch', input.branch.trim())
      const path =
        typeof input.workflow === 'string' && input.workflow.trim()
          ? `/repos/${repo}/actions/workflows/${encodeURIComponent(input.workflow.trim())}/runs?${query}`
          : `/repos/${repo}/actions/runs?${query}`
      const page = await apiJson(path, token, signal)
      const runs = page.workflow_runs ?? []
      const lines = runs.map((run) => `${run.id} · ${runLine(run)}`)
      return {
        action,
        summary: [`${repo}: ${page.total_count} runs matched, newest ${runs.length}`, ...lines].join('\n'),
        total: page.total_count,
      }
    }

    if (action === 'run') {
      if (!Number.isSafeInteger(input.run_id)) throw new Error('run requires run_id.')
      const run = await apiJson(`/repos/${repo}/actions/runs/${input.run_id}`, token, signal)
      const jobsPage = await apiJson(`/repos/${repo}/actions/runs/${input.run_id}/jobs?per_page=100`, token, signal)
      const jobs = jobsPage.jobs ?? []
      const lines = [
        `${run.name} #${run.run_number} ${run.conclusion ?? run.status} on ${run.head_branch} (${run.event}) ${run.created_at}`,
        run.html_url,
      ]
      for (const job of jobs) {
        const failed = (job.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name)
        const state = job.conclusion ?? job.status
        lines.push(
          `  job ${job.id} ${job.name}: ${state}${job.runner_name ? ` on ${job.runner_name}` : ''}${failed.length ? ` · failed steps: ${failed.join(' + ')}` : ''}`,
        )
      }
      return {
        action,
        summary: lines.join('\n'),
        run_id: run.id,
        conclusion: run.conclusion,
        jobs: jobs.map((job) => ({ id: job.id, name: job.name, conclusion: job.conclusion, runner: job.runner_name })),
      }
    }

    if (action === 'logs') {
      if (!Number.isSafeInteger(input.run_id)) throw new Error('logs requires run_id.')
      const jobsPage = await apiJson(`/repos/${repo}/actions/runs/${input.run_id}/jobs?per_page=100`, token, signal)
      const jobs = jobsPage.jobs ?? []
      let job
      if (Number.isSafeInteger(input.job_id)) job = jobs.find((j) => j.id === input.job_id)
      else job = jobs.find((j) => j.conclusion === 'failure') ?? jobs[jobs.length - 1]
      if (!job) throw new Error(Number.isSafeInteger(input.job_id) ? `Job ${input.job_id} is not part of run ${input.run_id}.` : `Run ${input.run_id} has no jobs yet.`)
      let body
      try {
        body = await apiBytes(`/repos/${repo}/actions/jobs/${job.id}/logs`, token, signal)
      } catch (error) {
        if (/\b404\b/.test(String(error.message))) {
          return {
            action,
            summary: `job ${job.id} ${job.name} (${job.conclusion ?? job.status}): the log is not published yet; retry in a few seconds`,
            job_id: job.id,
            pending: true,
          }
        }
        throw error
      }
      let text = body.toString('utf8').replace(/^\uFEFF/, '').trimEnd()
      let clipped = false
      if (text.length > MAX_LOG_CHARS) {
        text = text.slice(-MAX_LOG_CHARS)
        clipped = true
      }
      const requested = Number.isSafeInteger(input.tail_lines) ? Math.min(400, Math.max(10, input.tail_lines)) : 80
      const shown = failureSection(text, requested)
      const header = [
        `log of job ${job.id} ${job.name} (${job.conclusion ?? job.status}) from run ${input.run_id}`,
        shown.label + (clipped ? ', log clipped to 2M chars' : ''),
        job.html_url,
      ].join('\n')
      return {
        action,
        summary: `${header}\n${shown.lines.join('\n')}`,
        job_id: job.id,
        truncated: shown.truncated || clipped,
      }
    }

    if (action === 'dispatch') {
      if (typeof input.workflow !== 'string' || !input.workflow.trim()) {
        throw new Error('dispatch requires workflow (a file name such as pc-render.yml, or a numeric workflow id).')
      }
      const workflow = input.workflow.trim()
      const ref = typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim() : 'main'
      const inputs = {}
      if (Array.isArray(input.inputs)) {
        for (const pair of input.inputs) {
          if (typeof pair !== 'string' || !pair.includes('=')) continue
          const index = pair.indexOf('=')
          inputs[pair.slice(0, index).trim()] = pair.slice(index + 1)
        }
      }
      const dispatchedAt = Date.now() - 5_000
      await apiPost(`/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, { ref, inputs }, token, signal)
      let found = null
      for (let attempt = 0; attempt < 6 && found === null; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 2_500))
        try {
          const page = await apiJson(
            `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=5&event=workflow_dispatch`,
            token,
            signal,
          )
          found = (page.workflow_runs ?? []).find((run) => Date.parse(run.created_at) >= dispatchedAt) ?? null
        } catch {
          // keep polling; a transient read failure is not a dispatch failure
        }
      }
      if (found === null) {
        return {
          action,
          summary: `dispatched ${workflow} on ${ref} (HTTP 204 accepted); no run appeared within ~15s — check later with action=runs, workflow=${workflow}`,
          dispatched: true,
        }
      }
      return {
        action,
        summary: [
          `dispatched ${workflow} on ${ref} → run ${found.id} #${found.run_number} ${found.status}`,
          runLine(found),
        ].join('\n'),
        dispatched: true,
        run_id: found.id,
      }
    }

    throw new Error(`Unsupported action "${action}".`)
  },
  }
}

/**
 * Where work runs: this tablet first, then the PC runner, then the cloud.
 * Rendered into every new conversation so the choice does not depend on memory.
 */
const ROUTING_TEXT = [
  '运行位置约定（PC 本地优先）：',
  '- 先看这台平板本地能不能做：读写工作区、跑 node/python 脚本、git、用 github_ci 查流水线状态，都优先在本地做，不为了省事丢给云端。',
  '- 需要重依赖（pytest/ruff/Playwright/Postgres/Office 渲染）、Windows 专有步骤、长驻进程或真实文件系统的，交给 PC 自托管 runner（LAPTOP-AGPTC0BM，标签 self-hosted, Windows, X64）：pc-*.yml 那些工作流就是给它的。',
  '- 需要平台隔离、版本矩阵、服务容器或发布 Pages 的，交给云端 Actions（ubuntu-latest）。',
  '- 决定之前先用 github_ci 看 runner 在线状态与目标工作流最近一次结果；runs 为 failure 时先看 logs 定位失败步骤，再决定在哪修。',
  '- 用户要求「在 PC 上跑」时：push 代码后调 github_ci 的 dispatch 动作发起对应 pc-*.yml，再用 runs/logs 回读结果，不要让人去网页手点。',
].join('\n')

function previewTool(ctx, present) {
  return {
    name: 'preview_document',
    description:
      'Open a document in the right-side preview. By default it renders docx, pptx, xlsx, pdf, odt, ods, or odp pages to PNG files in the workspace and lists them as deliverables; with as=document it lists the original file instead, which the sidebar preview renders natively. Either way the file becomes one click away in the conversation and the workspace file list.',
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Document to render. Relative paths resolve against the session working directory; the source is not modified.',
      },
      pages: {
        type: 'array',
        items: { type: 'integer' },
        description: 'One-based pages or slides to render. Omit for every page.',
      },
      dpi: {
        type: 'integer',
        description: 'Render resolution from 24 to 300. Defaults to 110.',
      },
      out_dir: {
        type: 'string',
        description: 'Folder for the PNG files, relative to the session working directory. Defaults to previews.',
      },
      force: {
        type: 'boolean',
        description: 'Render again even when the same source, DPI, and page selection are already cached in out_dir. Defaults to false.',
      },
      as: {
        type: 'string',
        enum: ['images', 'document'],
        description: 'images renders page PNGs for an exact-layout preview; document hands the original file to the sidebar preview, which renders docx, pptx, xlsx, and pdf itself. Defaults to images.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) =>
        [{ type: 'text', text: typeof value?.summary === 'string' ? value.summary : JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      const input = args ?? {}
      if (typeof input.input !== 'string' || !input.input.trim()) throw new Error('preview_document requires input (a document path).')
      if (exec.agent === undefined) throw new Error('preview_document requires an agent Session to resolve the workspace.')
      const kit = ctx.get('officeKit')
      if (kit === undefined) throw new Error('preview_document needs the document renderer, which is not mounted in this profile.')
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const source = isAbsolute(input.input) ? input.input : resolve(cwd, input.input)
      let stat
      try {
        stat = statSync(source)
      } catch {
        throw new Error(`preview_document cannot read ${source}: file not found.`)
      }
      if (!stat.isFile()) throw new Error(`preview_document cannot render ${source}: not a regular file.`)
      const extension = extname(source).slice(1).toLowerCase()
      if (!extension) throw new Error(`preview_document needs a file extension on ${source}.`)
      if (input.as === 'document') {
        present(exec, [{ path: source, description: `preview ${basename(source)} in the right sidebar` }])
        return {
          action: 'preview',
          summary: `${source}\nlisted as a deliverable: open it to preview ${basename(source)} in the right sidebar (the preview renders ${extension} natively).`,
          files: [source],
          mode: 'document',
        }
      }
      const version = String(stat.mtimeMs)
      const dpi = Number.isSafeInteger(input.dpi) ? Math.min(300, Math.max(24, input.dpi)) : 110
      const outDir = typeof input.out_dir === 'string' && input.out_dir.trim() ? resolve(cwd, input.out_dir.trim()) : join(cwd, 'previews')
      mkdirSync(outDir, { recursive: true })
      const stem = basename(source).replace(/\.[^.]+$/, '')
      const manifestPath = join(outDir, '.preview-manifest.json')
      const selection = Array.isArray(input.pages) && input.pages.length > 0 ? input.pages.filter(Number.isSafeInteger) : null
      if (input.force !== true) {
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
          const same = manifest.source === source && manifest.version === version && manifest.dpi === dpi &&
            JSON.stringify(manifest.pages ?? null) === JSON.stringify(selection ?? null)
          if (same && Array.isArray(manifest.files) && manifest.files.every((file) => existsSync(file))) {
            return {
              action: 'preview',
              summary: [
                `cached: ${manifest.files.length} page(s) of ${basename(source)} already rendered at ${manifest.dpi} DPI`,
                ...manifest.files.map((file) => `  ${file}`),
                'pass force=true to render again.',
              ].join('\n'),
              files: manifest.files,
              page_count: manifest.pageCount,
              dpi: manifest.dpi,
              cached: true,
            }
          }
        } catch {
          // no usable manifest: render
        }
      }
      const started = Date.now()
      const result = await kit.renderImages(
        {
          extension,
          source: {
            key: `${exec.agent.session.id}:${source}`,
            version,
            bytes: stat.size,
            async read() {
              return { bytes: readFileSync(source), version }
            },
          },
          ...(Array.isArray(input.pages) && input.pages.length > 0 ? { pages: input.pages.filter(Number.isSafeInteger) } : {}),
          dpi,
          maxImages: 30,
          maxPixels: 8_388_608,
          maxDimension: 8192,
          maxBytes: 32 * 1024 * 1024,
        },
        exec.signal,
      )
      const files = []
      for (const [index, image] of (result.images ?? []).entries()) {
        const page = image.page ?? index + 1
        const file = join(outDir, `${stem}-p${page}.png`)
        writeFileSync(file, Buffer.from(image.png))
        files.push(file)
      }
      if (files.length === 0) throw new Error(`preview_document rendered no pages for ${source}.`)
      const lines = [
        `rendered ${files.length} page(s) of ${basename(source)} at ${result.dpi ?? dpi} DPI with ${result.renderer ?? 'the document renderer'}`,
        ...files.map((file) => `  ${file}`),
        'open them from the workspace file list, or call present to show them in the conversation.',
      ]
      if (Array.isArray(result.missingFonts) && result.missingFonts.length > 0) {
        lines.push(`missing fonts: ${result.missingFonts.join(', ')}`)
      }
      const elapsed = Date.now() - started
      try {
        writeFileSync(manifestPath, JSON.stringify({
          source,
          version,
          dpi: result.dpi ?? dpi,
          pages: selection,
          files,
          pageCount: result.pageCount,
          renderedAt: new Date().toISOString(),
        }))
      } catch {
        // a manifest we cannot write only costs the next call a re-render
      }
      present(exec, files.map((file) => ({ path: file })))
      const timing = `in ${elapsed} ms`
      return {
        action: 'preview',
        summary: [`${lines[0]} ${timing}`, ...lines.slice(1)].join('\n'),
        files,
        page_count: result.pageCount,
        dpi: result.dpi ?? dpi,
        elapsed_ms: elapsed,
      }
    },
  }
}

/** @param ctx Host plugin context. */
export function apply(ctx, config) {
  /** Files each call wants listed as deliverables once its result settles. */
  const pendingPresentation = new WeakMap()
  const present = (exec, files) => {
    if (exec.agent === undefined || files.length === 0) return
    try {
      const boundary = ctx.agents.turnBoundaryOf(exec.agent.session)
      if (boundary.openTurnStartSeq === null) return
      pendingPresentation.set(exec, { session: exec.agent.session, turn: boundary.lastTurn, files })
    } catch {
      // no open turn: the files stay in the workspace without a deliverable row
    }
  }
  ctx.on('tools/result', (exec, result) => {
    const delivery = pendingPresentation.get(exec)
    pendingPresentation.delete(exec)
    if (delivery === undefined || result.isError) return
    delivery.session.append('deliverables/presented', { turn: delivery.turn, callId: exec.callId, files: delivery.files })
  })
  const definition = createTool(ctx, config ?? {})
  ctx.effect(() => ctx.tools.register(definition))
  ctx.effect(() => ctx.tools.register(previewTool(ctx, present)))
  ctx.effect(() => ctx.tools.register(pcRunTool(config ?? {})))
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'tool:github-ci',
      order: ctx.systemPrompt.getSectionOrder('TOOL_SCHEDULE') + 10,
      text: ROUTING_TEXT,
      retirement: 'github_ci is no longer available; ask the user where to run cloud and PC work.',
    }),
  )
}

export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'agents']
export const name = 'github-ci'
