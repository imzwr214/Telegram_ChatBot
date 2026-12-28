<template>
  <section class="ad-panel">
    <div class="ad-row">
      <strong>{{ t('ads.title') }}</strong>
      <RouterLink to="/ad-inbox">{{ t('inbox.title') }}</RouterLink>
      <span v-if="saved" class="badge">{{ t(saved.enabled && ready ? 'ads.on' : 'bot.ads.off') }}</span>
      <button class="btn-ghost btn-sm" type="button" :disabled="busy" @click="load">{{ t('ads.refresh') }}</button>
    </div>
    <div v-if="error" class="alert alert-error" role="alert">{{ error }}</div>
    <template v-if="saved">
      <p v-if="!ready" class="alert alert-error">{{ t('ads.missing') }}</p>
      <div v-if="stats" class="form-hint">{{ t('ads.stats', { ...stats, limit: saved.limit }) }}</div>
      <p class="form-hint">{{ t('ads.scope') }}</p>
      <form v-if="stats" class="ad-form" @submit.prevent="save">
        <label class="ad-row">
          <input type="checkbox" v-model="draft.enabled" :disabled="busy || (!ready && !draft.enabled)" />
          {{ t('ads.enable') }}
        </label>
        <div class="ad-fields">
          <label>{{ t('ads.model') }}
            <select v-model="draft.model" :disabled="busy">
              <option v-for="(label, id) in AD_MODELS" :key="id" :value="id">{{ label }}</option>
            </select>
          </label>
          <label>{{ t('ads.limit') }}
            <input type="number" v-model.number="draft.limit" required min="1" max="500" :disabled="busy" />
          </label>
        </div>
        <label>{{ t('ads.prompt') }}
          <textarea v-model="draft.prompt" rows="2" maxlength="300" :disabled="busy" :placeholder="t('ads.example')"></textarea>
        </label>
        <p class="form-hint">{{ t('ads.cost') }}</p>
        <label class="ad-row" v-if="draft.enabled && dirty">
          <input type="checkbox" v-model="ack" required />
          {{ t('ads.ack') }}
        </label>
        <div class="ad-row">
          <button class="btn-primary btn-sm" :disabled="!dirty || busy || (draft.enabled && (!ack || !ready))">{{ t('ads.save') }}</button>
          <span v-if="done && !dirty" role="status">{{ t('settings.saved') }}</span>
        </div>
      </form>
      <form v-if="ready && saved.enabled && !dirty" class="ad-form" @submit.prevent="test">
        <label>{{ t('ads.sample') }}
          <textarea v-model="sample" rows="2" required maxlength="500" :disabled="busy"></textarea>
        </label>
        <div class="ad-row">
          <button class="btn-ghost btn-sm" :disabled="busy || !sample.trim() || stats.used >= saved.limit">{{ t('ads.test') }}</button>
          <strong v-if="result" role="status">{{ t('bot.ads.' + result) }}</strong>
        </div>
      </form>
    </template>
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { AD_MODELS } from '../../shared/ad-filter.js'
import { useI18nStore } from '../stores/i18n'
import api from '../stores/api.js'

const t = useI18nStore().t
const saved = ref(null), draft = ref({}), stats = ref(null)
const ready = ref(false), busy = ref(false), done = ref(false), ack = ref(false)
const sample = ref(''), result = ref(''), error = ref('')
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(saved.value))

async function request(method, data) {
  busy.value = true
  done.value = false
  result.value = error.value = ''
  try {
    const res = await api({ url: '/api/ad-filter', method, data })
    ready.value = res.ready
    stats.value = res.stats
    saved.value = res.config
    draft.value = { ...res.config }
    result.value = res.verdict || ''
    done.value = method === 'put'
    ack.value = false
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
const load = () => request('get')
const save = () => request('put', { config: draft.value, acknowledgeCost: ack.value })
const test = () => request('post', { text: sample.value, acknowledgeCost: true })
onMounted(load)
</script>

<style scoped>
.ad-panel,.ad-form{display:grid;gap:12px;min-width:0}
.ad-row{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin:0}
.ad-row input{width:auto;accent-color:var(--primary)}
.ad-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:12px}
.ad-form label:not(.ad-row){display:grid;gap:6px;min-width:0}
.ad-form textarea{resize:vertical}
.ad-panel p{margin:0}
</style>
