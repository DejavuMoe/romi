<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import { homeMessages } from './home-messages'

const { localeIndex } = useData()
const m = computed(() => homeMessages[localeIndex.value] ?? homeMessages.root)
const prefix = computed(() => (localeIndex.value === 'root' ? '' : `/${localeIndex.value}`))
// Pages without a translation are linked at the root, in Simplified Chinese.
const link = (path: string, root = false) => withBase((root ? '' : prefix.value) + path)
</script>

<template>
  <div class="romi-home">
    <section class="home-intro" aria-labelledby="intro-title">
      <div>
        <p class="eyebrow">{{ m.eyebrow }}</p>
        <h1 id="intro-title"><template v-for="(line, i) in m.title" :key="i"><br v-if="i">{{ line }}</template></h1>
        <p class="intro-copy">{{ m.copy }}</p>
        <div class="home-actions">
          <a class="home-button primary" :href="link('/quick-start.html')">{{ m.start }} <span aria-hidden="true">→</span></a>
          <a class="home-button" :href="link('/guide.html')">{{ m.read }}</a>
        </div>
        <p class="home-meta">{{ m.meta[0] }} <span>{{ m.meta[1] }}</span> {{ m.meta[2] }}</p>
      </div>
      <figure class="home-topology">
        <div class="topology-heading"><span>{{ m.topologyTitle }}</span><span>Agent → Hub</span></div>
        <div class="topology-nodes" :aria-label="m.topologyNodes">
          <span>Linux <small>Agent</small></span><span>Linux <small>Agent</small></span><span>Linux <small>Agent</small></span>
        </div>
        <div class="topology-lines" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="topology-hub">
          <img :src="withBase('/logo.svg')" width="44" height="44" alt="">
          <div><strong>romi <span>Hub</span></strong><small>{{ m.hubSub }}</small></div>
          <span class="db-label">DuckDB</span>
        </div>
        <figcaption><template v-for="(line, i) in m.caption" :key="i"><br v-if="i">{{ line }}</template></figcaption>
      </figure>
    </section>
    <section class="home-section" aria-labelledby="features-title">
      <div class="section-heading"><p class="eyebrow">{{ m.usage.eyebrow }}</p><h2 id="features-title">{{ m.usage.title }}</h2></div>
      <div class="home-features">
        <article v-for="(feature, i) in m.features" :key="feature.anchor">
          <span class="section-number">0{{ i + 1 }}</span><h3>{{ feature.title }}</h3><p>{{ feature.text }}</p><a :href="link(`/guide.html#${feature.anchor}`)">{{ feature.link }} <span aria-hidden="true">↗</span></a>
        </article>
      </div>
    </section>
    <section class="home-reading home-section" aria-labelledby="reading-title">
      <div><p class="eyebrow">{{ m.docs.eyebrow }}</p><h2 id="reading-title"><template v-for="(line, i) in m.docs.title" :key="i"><br v-if="i">{{ line }}</template></h2><p>{{ m.docs.text }}</p></div>
      <div class="reading-links">
        <a v-for="item in m.links" :key="item.href" :href="link(item.href, item.root)"><span><strong>{{ item.title }}</strong><small>{{ item.text }}</small></span><span aria-hidden="true">→</span></a>
      </div>
    </section>
    <aside class="home-scope">{{ m.scope.text }}<a :href="link('/requirements.html', true)">{{ m.scope.link }}</a></aside>
  </div>
</template>
