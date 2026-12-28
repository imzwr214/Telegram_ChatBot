export const AD_MODELS = {
  '@cf/google/gemma-4-26b-a4b-it': 'Gemma 4 26B A4B',
  '@cf/ibm-granite/granite-4.0-h-micro': 'Granite 4.0 H Micro',
}

export const AD_DEFAULTS = {
  enabled: false,
  model: Object.keys(AD_MODELS)[0],
  limit: 500,
  prompt: '',
}

export function parseAdConfig(raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (typeof value?.enabled !== 'boolean' || !Object.hasOwn(AD_MODELS, value.model)
    || typeof value.model !== 'string' || !Number.isInteger(value.limit)
    || value.limit < 1 || value.limit > AD_DEFAULTS.limit
    || typeof value.prompt !== 'string' || value.prompt.length > 300) {
    throw new Error('Invalid ad filter settings')
  }
  return { enabled: value.enabled, model: value.model, limit: value.limit, prompt: value.prompt.trim() }
}
