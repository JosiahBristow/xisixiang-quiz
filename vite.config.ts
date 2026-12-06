import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

// 每次构建写入唯一版本号，前端通过对比线上 index.html 判断是否有新版本
const buildId = (process.env.GITHUB_SHA || Date.now().toString(36)).slice(0, 12)

function buildIdPlugin(): Plugin {
  return {
    name: 'inject-build-id',
    transformIndexHtml(html) {
      return html.replace(
        '</head>',
        `    <meta name="app-build" content="${buildId}" />\n  </head>`,
      )
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [vue(), buildIdPlugin()],
})
