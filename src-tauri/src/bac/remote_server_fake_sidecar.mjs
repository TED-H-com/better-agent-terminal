// JSON-RPC fixture only. It imports no agent/provider code and owns no sessions.
import { createInterface } from 'node:readline'
let calls = []
let answers = new Map()
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  let result
  let error
  if (method === 'fixture.reset') { calls = []; answers = new Map(); result = true }
  else if (method === 'fixture.calls') result = calls
  else if (method === 'fixture.turnEnd') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'event:claude:turn-end', params }) + '\n')
    result = true
  }
  else if (method === 'fixture.exit') result = true
  // What a method answers from now on: { method, result }, or { method, error } to fail.
  else if (method === 'fixture.answer') { answers.set(params.method, params); result = true }
  else {
    const call = { method, params }
    calls.push(call)
    const answer = answers.get(method)
    if (answer && 'error' in answer) error = { code: -32000, message: answer.error }
    else result = answer ? answer.result : call
  }
  await new Promise(resolve => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n', resolve))
  if (method === 'fixture.exit') process.exit(0)
}
