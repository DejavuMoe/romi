import DefaultTheme from 'vitepress/theme-without-fonts'
import type { Theme } from 'vitepress'
import Home from './Home.vue'
import './custom.css'

// English, Traditional Chinese and Japanese translate only these pages. The
// language switcher links to the same path in each language, so on a page that
// exists only in Simplified Chinese it opens that language's home page instead.
const translated = new Set(['', 'index', 'quick-start', 'guide', 'deployment', 'configuration', 'storage', 'security-baseline', 'legal'])

export default {
  extends: DefaultTheme,
  enhanceApp({ app, router }) {
    app.component('RomiHome', Home)
    router.onBeforeRouteChange = to => {
      const match = new URL(to, 'http://localhost').pathname.match(/^\/(en|zh-TW|ja)\/(.*?)(?:\.html)?$/)
      if (!match || translated.has(match[2])) return
      void router.go(`/${match[1]}/`)
      return false
    }
  }
} satisfies Theme
