import { gatewayModel } from './agent/gateway.ts'
import { startService } from './app.ts'
import { loadConfig } from './config.ts'

const config = loadConfig()
const apiKey = process.env.SUMOPOD_API_KEY
if (!apiKey) throw new Error('SUMOPOD_API_KEY is empty. Add it to .env.')

const stop = await startService(config, gatewayModel({ apiKey, baseUrl: config.LLM_BASE_URL, modelId: config.MODEL_ID, effort: config.MODEL_EFFORT }))
console.log(`Support agent listening on port ${config.PORT}, model ${config.MODEL_ID}. Refund approvals: ${config.APPROVAL_URL}`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stop().then(() => process.exit(0)))
}
