<template>
  <main class="page inbox">
    <div class="page-header">
      <h2 class="page-title">{{ t('inbox.title') }}</h2>
      <button class="btn-ghost btn-sm" :disabled="busy" @click="load([])">{{ t('ads.refresh') }}</button>
    </div>
    <p class="form-hint">{{ t('inbox.hint') }}</p>
    <div v-if="error" class="alert alert-error" role="alert">{{ error }}</div>
    <div v-if="notice" class="alert alert-success" role="status">{{ notice }}</div>
    <span v-if="busy" class="spinner"></span>
    <p v-else-if="!items.length && !error" class="card empty">{{ t('inbox.empty') }}</p>
    <article class="card item" v-for="row in items" :key="row.id">
      <header>
        <span class="badge">{{ t('bot.ads.' + row.verdict) }}</span>
        <strong>ID {{ row.user_id }}</strong>
        <time>{{ new Date(row.created * 1000).toLocaleString() }}</time>
      </header>
      <p dir="auto">{{ row.preview }}</p>
      <footer>
        <button v-for="action in actions" :key="action" :disabled="busy"
          :class="[action === 'release' ? 'btn-primary' : 'btn-ghost', 'btn-sm']"
          @click="act(row, action)">{{ t('inbox.' + action) }}</button>
      </footer>
    </article>
    <footer v-if="pages.length || more">
      <button class="btn-ghost btn-sm" :disabled="busy || !pages.length" @click="load(pages.slice(0,-1))">← {{ t('inbox.prev') }}</button>
      <button class="btn-ghost btn-sm" :disabled="busy || !more" @click="load([...pages, items.at(-1).id])">{{ t('inbox.next') }} →</button>
    </footer>
  </main>
</template>

<script setup>
import { ref, onMounted } from 'vue'
import api from '../stores/api.js'
import { useI18nStore } from '../stores/i18n'
const t = useI18nStore().t
const actions = ['release', 'allow', 'block', 'delete']
const items = ref([]), pages = ref([]), more = ref(false), busy = ref(false)
const error = ref(''), notice = ref('')

async function load(stack, message = '') {
  busy.value = true
  error.value = ''
  notice.value = message
  try {
    const data = await api.get('/api/ad-inbox', { params: { before: stack.at(-1) } })
    pages.value = stack
    items.value = data.items
    more.value = data.more
  } catch (e) { error.value = e.message }
  finally { busy.value = false }
}

async function act(row, action) {
  if (busy.value || !window.confirm(t('inbox.confirm', {
    uid: row.user_id, action: t('inbox.' + action), effect: t('inbox.effect.' + action),
  }))) return
  busy.value = true
  error.value = notice.value = ''
  try {
    await api.post('/api/ad-inbox', { id: row.id, action })
    items.value = items.value.filter(item => item.id !== row.id)
    await load(items.value.length ? pages.value : pages.value.slice(0,-1), t('inbox.done', { action: t('inbox.' + action) }))
  } catch (e) { error.value = e.message }
  finally { busy.value = false }
}
onMounted(() => load([]))
</script>

<style scoped>
.inbox{display:grid;gap:14px;align-content:start}
.inbox .page-header,.inbox p{margin:0}
.item,.empty{padding:18px}
.empty{text-align:center;color:var(--text2)}
.item{display:grid;gap:14px;min-width:0}
.item p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7}
header,footer{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
time{font-size:12px;color:var(--text2);margin-left:auto}
</style>
